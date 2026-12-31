import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { operations, reviewLab, owner, room } from './helpers/review-room.mjs';
import { until } from './helpers/runner-room.mjs';
import { HubDB } from '../src/db.mjs';
import { Tasks } from '../src/tasks.mjs';
import { listWorktrees } from '../src/worktrees.mjs';

async function setup(t, args) {
  const r = await reviewLab(args);
  t.after(r.close);
  return r;
}
const defect = { severity: 'major', reproducer: 'Send boolean', expected: 'Rejected', observed: 'Accepted' };
const note = { note: 'Operator inspected disposable results' };
async function clear(r) {
  const sha = r.commit();
  await r.submit(sha);
  await r.pass(sha);
  await r.act(owner, 'accept-ops', operations(sha));
  return sha;
}
for (const protectedTask of [false, true])
  test(`a later commit cannot inherit review • protected=${protectedTask}`, async (t) => {
    const r = await setup(t, { protectedTask });
    const a = r.commit();
    await r.submit(a);
    r.commit('[1]');
    const complete = async () => await r.act(owner, 'complete', { note: a });
    if (protectedTask) {
      await assert.rejects(complete, /clearance/);
      assert.ok((await r.read()).lease.held);
      await assert.rejects(async () => await r.act(r.reviewer, 'review-accept'), /Target moved/);
      await assert.rejects(
        r.act(owner, 'defer', { ...note, responsible: 'human', due_at: Date.now() + 60000 }),
        /Target moved/,
      );
      assert.equal((await r.read()).review_detail.current.ready, false);
    } else {
      await complete();
      assert.equal((await r.read()).lease, null);
      assert.equal((await r.read()).attempts.length, 0);
    }
  });

test('identity • no author approval, token substitution, stale author, handle or room resurrection', async (t) => {
  const r = await setup(t),
    { act, reviewer, author, db } = r;
  await act(reviewer, 'predict', { note: 'Try null' });
  const inspected = r.commit();
  await r.submit(inspected);
  await assert.rejects(async () => await act(reviewer, 'predict', note));
  await assert.rejects(async () => await act(author, 'review-accept'), /permitted/);
  await act(reviewer, 'review-accept');
  await assert.rejects(async () => await act(reviewer, 'verdict', { verdict: 'PASS', inspected, ...note }), /Inspect/);
  await assert.rejects(async () => await act(reviewer, 'review-inspect', { inspected: r.base, ...note }), /exact/);
  await assert.rejects(async () => await act(r.issue('reviewer'), 'review-inspect', { inspected, ...note }), /permitted/);
  await act(reviewer, 'review-inspect', { inspected, ...note });
  await act(reviewer, 'verdict', { inspected, verdict: 'PASS', ...note });
  await assert.rejects(async () => await act(reviewer, 'verify'), /permitted/);
  await act(owner, 'verify');
  assert.equal((await r.read()).review_detail.current.verified, true);
  db.revokeParticipantToken(reviewer.tokenId);
  await assert.rejects(async () => await act(owner, 'accept-ops', operations(inspected)), /authority/);
  assert.equal((await r.read()).review_detail.current.verified, false);
  r.runner.deleteAgent('reviewer');
  r.runner.createAgent({
    id: 'reviewer',
    reclaim: true,
    provider: 'codex',
    model: 'gpt-5.4',
    command: [process.execPath, path.resolve('test/fixtures/fake-codex.mjs')],
  });
  await assert.rejects(async () => await act(r.issue('reviewer'), 'review-accept'));
  await assert.rejects(async () => await act(reviewer, 'defect', defect), /membership/);
});

test('operational deferral requires a future deadline and current evidence, and replays after expiry', async (t) => {
  const r = await setup(t);
  const sha = r.commit();
  await r.submit(sha);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const fields = { ...note, responsible: 'reviewer', due_at: now + 60000 };
  const stale = r.request('defer', fields);
  await r.pass(sha);
  await assert.rejects(r.tasks.command(stale, owner), /Refresh review evidence/);
  await assert.rejects(r.act(owner, 'defer', { ...fields, responsible: 'absent' }), /current room member/);
  for (const due_at of [undefined, null, 'later', String(fields.due_at), now - 1, now, now + 0.5, Number.MAX_SAFE_INTEGER])
    await assert.rejects(r.act(owner, 'defer', { ...fields, due: 'tomorrow', due_at }), /future deadline/);
  const req = r.request('defer', fields);
  const receipt = await r.tasks.command(req, owner);
  t.mock.timers.tick(60000);
  assert.deepEqual(await r.tasks.command(req, owner), receipt);
  await assert.rejects(r.tasks.command({ ...req, due_at: now + 90000 }, owner), /different command/);
  const { current, evidence } = (await r.read()).review_detail;
  assert.equal(current.deferred.due_at, fields.due_at);
  assert.equal(current.ready, false);
  await assert.rejects(r.act(owner, 'complete', note), /clearance/);
  evidence.deferred = { owner: 'reviewer', ...note, due: 'Before release' };
  r.tasks.reviews.save(evidence);
  assert.deepEqual((await r.read()).review_detail.current.deferred, evidence.deferred);
  await assert.rejects(r.act(owner, 'complete', note), /clearance/);
});

test('transaction rollback, restart, replay, missing and altered receipts, deferred ops and dirty HEAD', async (t) => {
  const r = await setup(t),
    { tasks, db, act, read } = r;
  const sha = r.commit();
  await r.submit(sha);
  await r.inspect(sha);
  await act(r.reviewer, 'verdict', { inspected: sha, verdict: 'PASS', ...note });
  await assert.rejects(
    async () => await act(owner, 'accept-ops', { ...note, receipts: [{ outcome: 'passed' }] }),
    /local checks/,
  );
  await act(r.author, 'assert-check', {
    check_id: 'json-syntax-v1',
    outcome: 'passed',
    environment: 'outside',
    started: 0,
    ended: 1,
    output_digest: '0'.repeat(64),
    ...note,
  });
  assert.equal((await read()).review_detail.current.progress[1].state, 'missing');
  const req = r.request('verify');
  db.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT,'cut'); END`);
  await assert.rejects(async () => await tasks.command(req, owner), /cut/);
  db.db.exec('DROP TRIGGER interrupt');
  assert.equal((await read()).review_detail.evidence.receipts, undefined);
  const reply = await tasks.command(req, owner);
  const other = new HubDB(db.dbPath);
  try {
    assert.deepEqual(await new Tasks({ db: other }).command(req, owner), reply);
  } finally {
    other.close();
  }
  assert.equal((await read()).history.filter((h) => h.action === 'verify').length, 1);
  await assert.rejects(async () => await tasks.command({ ...req, note: 'different' }, owner), /different command/);
  const d = (await read()).review_detail.evidence;
  for (const edit of [
    (x) => x.receipts.pop(),
    (x) => (x.receipts[0].candidate = r.base),
    (x) => (x.receipts[0].artifact = 'other'),
    (x) => (x.receipts[0].provenance = 'external'),
    (x) => (x.receipts[1].output_digest = 'x'),
    (x) => (x.manifest.criteria = 'new'),
  ]) {
    const bad = structuredClone(d);
    edit(bad);
    tasks.reviews.save(bad);
    assert.equal((await read()).review_detail.current.verified, false);
    await assert.rejects(async () => await act(owner, 'accept-ops', operations(sha)));
    tasks.reviews.save(d);
  }
  await act(owner, 'defer', { ...note, responsible: 'human', due_at: Date.now() + 60000, due: 'Before any integration' });
  await assert.rejects(async () => await act(owner, 'complete', note), /clearance/);
  await act(owner, 'accept-ops', operations(sha));
  assert.equal((await read()).review_detail.current.ready, true);
  fs.writeFileSync(r.cwd + '/loose', 'dirty');
  await assert.rejects(async () => await act(owner, 'complete', note), /clearance/);
  fs.unlinkSync(r.cwd + '/loose');
  r.commit('[2]');
  await assert.rejects(async () => await act(owner, 'complete', note), /clearance/);
});

test('structured findings survive rework, new artifact, late arrival and explicit disposition', async (t) => {
  const r = await setup(t),
    { act, reviewer, read } = r;
  const inspected = r.commit('invalid'),
    { artifact } = await r.submit(inspected);
  await r.inspect(inspected);
  await act(reviewer, 'defect', defect);
  await act(reviewer, 'verdict', { inspected, verdict: 'REWORK', ...note });
  await act(owner, 'verify');
  assert.equal((await read()).review_detail.current.progress[1].state, 'failed');
  const generation = (await read()).lease.generation;
  await act(owner, 'revise', note);
  assert.equal((await read()).can_write, false);
  await act(r.author, 'claim');
  assert.ok((await read()).lease.generation > generation);
  const b = r.commit('{}');
  await r.submit(b);
  assert.notEqual((await read()).artifact, artifact);
  const old = (await read(artifact)).review_detail;
  assert.equal(old.evidence.verdict, 'REWORK');
  await act(owner, 'dispose', { finding_id: old.findings[0].id, artifact, ...note });
  await assert.rejects(async () => await act(reviewer, 'review-accept', { artifact }), /active submission/);
  await r.pass(b);
  await assert.rejects(act(owner, 'accept-ops', { ...operations(b), artifact }), /active submission/);
  await act(owner, 'accept-ops', operations(b));
  await act(owner, 'complete', note);
  assert.equal((await read()).review_detail.current.ready, true);
  const late = r.request('defect', { artifact, ...defect, revision: 1 });
  const specialist = r.issue('worker2');
  await r.tasks.command(late, specialist);
  await r.tasks.command(late, specialist);
  const final = (await read()).review_detail;
  assert.equal(final.current.ready, false);
  assert.equal(final.current.open, 1);
  assert.equal(final.history.length, 2);
  assert.equal((await read()).status, 'completed');
});

test('concurrent amendment and closure serialize on independent SQLite writers', async (t) => {
  const r = await setup(t, { linked: true });
  await clear(r);
  const signal = new SharedArrayBuffer(4),
    flag = new Int32Array(signal);
  const jobs = [r.request('complete', note), r.request('supersede', { criteria: 'Stricter rubric' })].map((command) => {
    const worker = new Worker(new URL('./fixtures/task-writer.mjs', import.meta.url), {
      workerData: { file: r.db.dbPath, signal, command, auth: owner },
    });
    return Promise.all([once(worker, 'message'), once(worker, 'exit')]).then(([[reply]]) => reply);
  });
  await until(() => Atomics.load(flag, 0) === 2);
  Atomics.store(flag, 0, 3);
  Atomics.notify(flag, 0);
  const replies = await Promise.all(jobs);
  assert.equal(replies.filter((x) => x.ok).length, 1);
  assert.equal(replies.filter((x) => x.error === 409).length, 1);
  if ((await r.read()).status === 'completed') await r.act(owner, 'reopen', { criteria: 'Stricter rubric' });
  assert.equal((await r.read()).review_detail.current, null);
  assert.equal((await r.read()).criteria, 'Stricter rubric');
  assert.ok((await r.read()).review_detail.history[0].invalid);
});

test('REST and MCP scope • instance-bound review and hidden channel denial', async (t) => {
  const r = await setup(t);
  const a = r.commit();
  await r.submit(a);
  const post = (token, route, data) =>
    fetch(r.url + route, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  const rpc = (args) =>
    post(r.reviewer.token, '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hub_task', arguments: args },
    });
  const cmd = r.request('review-accept');
  assert.equal((await post(r.author.token, '/api/tasks', cmd)).status, 403);
  const response = await rpc(cmd);
  assert.match(await response.text(), /review-accept/);
  assert.ok((await r.read()).review_detail.current.accepted);
  const data = await (await rpc({ ...room, id: r.id })).text();
  assert.ok(data.includes(a));
  for (const secret of [r.cwd, r.author.token, r.reviewer.token, 'author_token', 'reviewer_token'])
    assert.ok(!data.includes(secret));
  r.db.setChannelMember('general', 'reviewer', 'kick');
  assert.ok(!(await (await rpc({ ...room, id: r.id })).text()).includes(a));
  r.db.setChannelMember('general', 'reviewer', 'add');
  assert.equal((await r.read()).review_detail.current.ready, false);
  await assert.rejects(async () => await r.act(r.reviewer, 'review-inspect', { inspected: a, ...note }), /authority/);
});

async function mergeRoute(r) {
  const login = await fetch(r.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: r.token }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
  const wt = (await listWorktrees(r.cwd)).worktrees.find((w) => !w.is_main);
  return (body = {}) =>
    fetch(`${r.url}/api/worktrees/${wt.id}/merge`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspace_id: 'default', expected_head: wt.head, expected_base: 'main', ...body }),
    });
}

test('protected Git • exact owner fast-forward only, no implicit MCP fallback, late defect is not an undo', async (t) => {
  const r = await setup(t, { linked: true }),
    sha = await clear(r),
    merge = await mergeRoute(r);
  assert.equal((await merge()).status, 409);
  await r.act(owner, 'complete', note);
  await assert.rejects(
    r.db.withTaskIntegration('other', r.source, () => assert.fail()),
    /local review/,
  );
  for (const args of [
    { expected_head: sha.slice(0, 12) },
    { expected_base: 'elsewhere' },
    { strategy: 'squash' },
    { strategy: 'rebase' },
    { remove_after: true },
  ]) {
    const res = await merge(args);
    assert.equal(res.status, 409, await res.text());
    assert.equal(r.git('rev-parse', 'HEAD'), r.base);
  }
  const res = await merge();
  assert.equal(res.status, 200, await res.text());
  assert.equal(r.git('rev-parse', 'HEAD'), sha);
  await r.act(r.reviewer, 'defect', defect);
  const current = (await r.read()).review_detail.current;
  assert.equal(current.integrated, sha);
  assert.equal(current.ready, false);
  assert.equal(current.open, 1);
});

test('post-completion changed target and revoked author block Git', async (t) => {
  const r = await setup(t, { linked: true });
  await clear(r);
  await r.act(owner, 'complete', note);
  const merge = await mergeRoute(r);
  r.git('commit', '--allow-empty', '-qm', 'other');
  assert.equal((await merge()).status, 409);
  assert.equal((await r.read()).review_detail.current.ready, false);
  r.db.revokeParticipantToken(r.author.tokenId);
  assert.match((await r.read()).review_detail.current.blockers.join(','), /authority/);
});

test('wrong scope, skipped and uncertain checks never verify; BLOCKED stays historical', async (t) => {
  const r = await setup(t);
  const sha = r.commit();
  await assert.rejects(async () => await r.submit(r.base));
  await r.submit(sha);
  await r.inspect(sha);
  await r.act(r.reviewer, 'verdict', { verdict: 'BLOCKED', inspected: sha, ...note });
  await r.act(owner, 'verify');
  assert.equal((await r.read()).review_detail.current.verified, false);
  await r.act(owner, 'revise', note);
  await r.act(r.author, 'claim');
  const outside = r.commit('bad', 'outside');
  await assert.rejects(async () => await r.submit(outside), /scope/);
  const { verify } = await import('../src/review-git.mjs');
  const states = await verify(r.cwd, { candidate: sha, changed: ['outside'], checks: ['json-syntax-v1', 'unsupported'] }, 'fake');
  assert.deepEqual(
    states.map((x) => x.outcome),
    ['skipped', 'uncertain'],
  );
});

test('revocation between rework and reclaim keeps protection', async (t) => {
  const r = await setup(t);
  await r.submit(r.commit());
  await r.act(owner, 'revise', note);
  r.db.setChannelMember('general', 'worker1', 'kick');
  r.db.setChannelMember('general', 'worker1', 'add');
  await assert.rejects(async () => await r.act(r.author, 'claim'), /authority/);
  assert.ok((await r.read()).lease.held);
});

test('compact read, late pass invalidation and interrupted Git remain fail-closed', async (t) => {
  const r = await setup(t, { linked: true }),
    sha = await clear(r);
  await r.act(owner, 'complete', note);
  const compact = (await r.tasks.readWithEvidence({ ...room, id: r.id, summary: true }, r.reviewer)).task;
  assert.equal(compact.history, undefined);
  assert.ok(compact.review_summary.ready);
  const p = r.tasks.reviews.project(r.tasks.task(r.id));
  await assert.rejects(
    r.db.withTaskIntegration(
      'default',
      r.cwd,
      async (guard) => {
        await guard({
          source: r.source,
          target: r.cwd,
          expected_head: sha,
          expected_base: 'main',
          reviewed: sha,
          strategy: 'merge',
        });
        throw Error('cut after authorization');
      },
      (task, merge) => r.tasks.reviews.authorizeMerge(task, merge),
    ),
    /cut/,
  );
  const reopened = new HubDB(r.db.dbPath);
  try {
    assert.throws(() => reopened.assertNoIntegration('other', p.repo), /interrupted/);
    assert.equal(
      (await new Tasks({ db: reopened }).readWithEvidence({ ...room, id: r.id, summary: true }, owner)).task.review_summary.ready,
      false,
    );
  } finally {
    reopened.close();
  }
  // Exercise the documented recovery against an isolated copy. Removing the
  // exact interrupted operation neither certifies a merge nor releases a peer.
  const backup = path.join(r.root, 'rehearsal.sqlite');
  r.db.db.prepare('VACUUM INTO ?').run(backup);
  const isolated = new HubDB(backup);
  try {
    const { db } = isolated;
    const held = db.prepare('SELECT repo,workspace,started FROM task_integrations WHERE repo=?').get(p.repo);
    const clear = db.prepare('DELETE FROM task_integrations WHERE repo=? AND workspace=? AND started=?');
    db.prepare('INSERT INTO task_integrations VALUES (?,?,?)').run('other', 'second', held.started);
    db.exec('BEGIN IMMEDIATE');
    assert.equal(clear.run(held.repo, held.workspace, 'stale').changes, 0);
    db.exec('ROLLBACK');
    isolated.assertNoIntegration('third', 'third');
    assert.throws(() => isolated.assertNoIntegration(held.workspace, held.repo), /interrupted/);
    db.exec('BEGIN IMMEDIATE');
    assert.equal(clear.run(held.repo, held.workspace, held.started).changes, 1);
    db.exec('COMMIT');
    isolated.assertNoIntegration(held.workspace, held.repo);
    assert.throws(() => isolated.assertNoIntegration('second', 'other'), /interrupted/);
    const tasks = new Tasks({ db: isolated });
    const t = tasks.task(r.id);
    assert.equal(tasks.reviews.project(t).active, 1);
    assert.equal(tasks.reviews.load(t).d.integrated, undefined);
  } finally {
    isolated.close();
  }
  assert.throws(() => r.db.assertNoIntegration('default', p.repo), /interrupted/);
  await r.act(r.reviewer, 'defect', { ...defect, observed: `See ${r.cwd} ${r.reviewer.token}` });
  const result = await r.read();
  assert.equal(result.review_detail.current.open, 1);
  assert.ok(!JSON.stringify(result).includes(r.cwd));
  assert.ok(!JSON.stringify(result).includes(r.reviewer.token));
});

test('offer cannot be downgraded, previous author cannot be assigned as reviewer, fixed checks only', async (t) => {
  const r = await setup(t, { linked: true });
  const a = r.commit();
  const submission = r.request('submit', { candidate: a, ...note });
  const reply = await r.tasks.command(submission, r.author);
  assert.deepEqual(await r.tasks.command(submission, r.author), reply);
  assert.equal((await r.read()).review_detail.history.length, 1);
  await assert.rejects(async () => await r.act(owner, 'supersede', { review: false }), /removed/);
  await assert.rejects(async () => await r.act(owner, 'supersede', { reviewer: 'worker1' }), /previous author/);
  await assert.rejects(async () => await r.act(owner, 'supersede', { checks: ['run-anything'] }), /supported checks/);
  await assert.rejects(async () => await r.act(r.author, 'supersede', { criteria: 'skip' }), /permitted/);
  assert.equal((await r.read()).artifact, reply.artifact);
  const m = r.request('review-accept');
  assert.deepEqual(await r.tasks.command(m, r.reviewer), await r.tasks.command(m, r.reviewer));
  await assert.rejects(async () => await r.act(r.reviewer, 'review-accept'), /Already/);
  const stale = r.request('review-inspect', { inspected: a, ...note });
  await r.act(owner, 'supersede', { criteria: 'Must check schema too' });
  await assert.rejects(async () => await r.tasks.command(stale, r.reviewer), /Stale/);
  assert.equal((await r.read()).review_detail.history[0].invalid, 'supersede changed assignment or scope');
});

test('post-completion linked source drift and late defect block an otherwise exact Git preview', async (t) => {
  const r = await setup(t, { linked: true });
  await clear(r);
  await r.act(owner, 'complete', note);
  const original = await mergeRoute(r);
  await r.act(r.reviewer, 'defect', defect);
  assert.equal((await original()).status, 409);
  const f = (await r.read()).review_detail.findings[0];
  await r.act(owner, 'dispose', { finding_id: f.id, ...note });
  assert.equal((await original()).status, 409);
  assert.equal((await r.read()).review_detail.current.verified, false);
  r.commit('[3]');
  const updated = await mergeRoute(r);
  assert.equal((await updated()).status, 409);
  assert.equal(r.git('rev-parse', 'HEAD'), r.base);
});

test('linked source must stay clean at operator acceptance, completion and protected merge', async (t) => {
  const r = await setup(t, { linked: true });
  const a = r.commit();
  await r.submit(a);
  await r.pass(a);
  const loose = r.source + '/loose';
  fs.writeFileSync(loose, 'dirty');
  await assert.rejects(async () => await r.act(owner, 'accept-ops', operations(a)), /clean/);
  fs.unlinkSync(loose);
  await r.act(owner, 'accept-ops', operations(a));
  fs.writeFileSync(loose, 'dirty');
  await assert.rejects(async () => await r.act(owner, 'complete', note), /clearance/);
  fs.unlinkSync(loose);
  await r.act(owner, 'complete', note);
  r.commit('[3]');
  assert.equal((await r.read()).review_detail.current.verified, false);
  const merge = await mergeRoute(r);
  assert.equal((await merge()).status, 409);
});

test('worktree verifier does not execute supplied data and explicitly records trailing whitespace', async (t) => {
  const r = await setup(t);
  const sha = r.commit('{"scripts":{"test":"not a command"}}  \n');
  await r.submit(sha);
  await r.pass(sha);
  const review = (await r.read()).review_detail;
  assert.deepEqual(
    review.current.progress.map((x) => x.state),
    ['failed', 'passed'],
  );
  assert.ok(!review.current.verified);
  assert.equal(r.runner.store.history().length, 0);
});

test('protected grants bind the named target and the reviewed rework branch even at identical commits', async (t) => {
  const r = await setup(t, { linked: true });
  await r.act(r.author, 'release');
  r.git('switch', '-qc', 'other');
  await assert.rejects(r.act(r.author, 'claim'), /Target changed/);
  assert.equal((await r.read()).lease, null);
  r.git('switch', '-q', 'main');
  await r.act(r.author, 'claim');
  await r.submit(r.commit());
  await r.act(owner, 'revise', note);
  r.git('-C', r.source, 'switch', '-qc', 'replacement');
  await assert.rejects(r.act(r.author, 'claim'), /Rework checkout changed/);
  assert.ok((await r.read()).lease.held);
  r.git('-C', r.source, 'switch', '-q', 'patch');
  await r.act(r.author, 'claim');
  assert.ok((await r.read()).can_write);
});

test('display order is independent of the reviewed path set', async (t) => {
  const r = await setup(t, { linked: true });
  await r.act(r.author, 'release');
  await r.act(owner, 'supersede', { target: 'worker1', paths: ['example.json', 'z.json'] });
  await r.act(r.author, 'accept');
  await r.act(r.author, 'claim');
  r.commit();
  const sha = r.commit('{}', 'z.json');
  await r.submit(sha);
  await r.pass(sha);
  await r.act(owner, 'accept-ops', operations(sha));
  fs.writeFileSync(r.root + '/order', 'z.json\n');
  r.git('config', 'diff.orderFile', r.root + '/order');
  assert.ok((await r.read()).review_detail.current.ready);
  fs.writeFileSync(r.source + '/example.json', '{"updated":true}');
  await assert.rejects(r.act(owner, 'complete', note), /clearance/);
  fs.writeFileSync(r.source + '/example.json', '{}');
  await r.act(owner, 'complete', note);
});

test('exact evidence pages older findings without repeats or skipped dispositions', async (t) => {
  const r = await setup(t);
  const { artifact } = await r.submit(r.commit());
  for (let i = 0; i < 21; i++) {
    await r.act(r.reviewer, 'defect', { ...defect, reproducer: 'case ' + i });
    const finding_id = (await r.read()).review_detail.findings[0].id;
    await r.act(owner, 'dispose', { finding_id, ...note });
  }
  const first = (await r.read(artifact)).review_detail;
  assert.equal(first.findings.length, 20);
  assert.equal(first.before_finding, first.findings.at(-1).id);
  const { task } = await r.tasks.readWithEvidence(
    { ...room, id: r.id, evidence: artifact, before_finding: first.before_finding },
    r.reviewer,
  );
  assert.equal(task.review_detail.findings.length, 1);
  assert.equal(task.review_detail.findings[0].reproducer, 'case 0');
  assert.equal(task.review_detail.findings[0].disposition, note.note);
  assert.equal(task.review_detail.before_finding, null);
});

test('only an owner can retire an inspected cancellation with no outstanding work', async (t) => {
  const r = await setup(t);
  const args = { confirm: true, ...note };
  await r.act(owner, 'cancel');
  await assert.rejects(r.act(owner, 'retire', args), /grant/);
  await r.act(owner, 'reconcile', args);
  await assert.rejects(r.act(r.author, 'retire', args), /permitted/);
  await assert.rejects(r.act(owner, 'retire', note), /Confirm/);
  await assert.rejects(r.act(owner, 'retire', { ...args, evidence_seq: 1 }), /Refresh/);
  await r.act(owner, 'retire', args);
  const view = (await r.read()).review_detail;
  assert.equal(view.active, false);
  assert.equal(view.current, null);
  assert.equal(r.git('rev-parse', 'HEAD'), r.base);
  await assert.rejects(r.act(owner, 'retire', args), /active/);
});

test('linked candidates require an actual protected integration', async (t) => {
  const r = await setup(t, { linked: true });
  await clear(r);
  await r.act(owner, 'complete', note);
  await assert.rejects(r.act(owner, 'retire', { ...note, confirm: true }), /direct/);
  assert.equal((await r.read()).review_detail.active, true);
  assert.equal(r.git('rev-parse', 'HEAD'), r.base);
});

test('moving the protected target to another branch after claim prevents a managed send', async (t) => {
  const r = await setup(t);
  const prompts = path.join(r.root, 'prompts');
  r.runner.updateAgent('worker1', { cwd: r.cwd, env: { FAKE_CODEX_PROMPTS_FILE: prompts } });
  r.git('switch', '-qc', 'other');
  const { run } = await r.act(r.author, 'start');
  await until(() => r.tasks.attempt(run).terminal);
  assert.equal(r.tasks.attempt(run).dispatched, null);
  assert.equal(fs.existsSync(prompts), false);
  assert.match(r.runner.store.getRun(run).error, /Project changed/);
});

for (const linked of [false, true])
  test(`managed rework starts at the inspected candidate while retaining the original diff base, linked=${linked}`, async (t) => {
    const r = await setup(t, { linked });
    const file = path.join(r.root, 'prompts');
    r.runner.updateAgent('worker1', { cwd: r.source, env: { FAKE_CODEX_PROMPTS_FILE: file } });
    if (linked) r.db.setChannelWorktree({ channel: room.channel, worktree_id: 'patch', worktree_path: r.source });
    const candidate = r.commit();
    const { artifact } = await r.submit(candidate);
    await r.act(owner, 'revise', note);
    await r.act(r.author, 'claim');
    const { run } = await r.act(r.author, 'start');
    await until(() => r.tasks.attempt(run).terminal);
    const attempt = r.tasks.attempt(run);
    assert.equal(attempt.checkout, candidate);
    assert.equal(attempt.outcome, 'done');
    const { text } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const snap = JSON.parse(text.slice(text.indexOf('{')));
    assert.equal(snap.requested_base, r.base);
    assert.equal(snap.checkout, candidate);
    assert.equal(snap.returned_artifact, artifact);
    const next = r.commit('{"second":true}');
    await r.submit(next);
    const view = await r.read();
    assert.notEqual(view.artifact, artifact);
    assert.equal(view.review_detail.evidence.manifest.base, r.base);
    assert.equal(view.review_detail.current.candidate, next);
  });

test('the protected project follows a case alias across workspaces and stored spellings', async (t) => {
  const r = await setup(t, { linked: true });
  const alias = path.join(r.root, 'PROJECT');
  if (!fs.existsSync(alias)) return t.skip('case-sensitive volume');
  const sha = await clear(r);
  await r.act(owner, 'complete', note);
  await assert.rejects(r.db.withTaskIntegration('alias', alias, () => assert.fail()), /requires local review/);
  r.db.db.prepare('UPDATE review_projects SET repo=?,root=? WHERE task=?').run(path.join(alias, '.git'), alias, r.id);
  await assert.rejects(r.db.withTaskIntegration('alias', r.cwd, () => assert.fail()), /requires local review/);
  assert.ok((await r.read()).review_detail.current.ready);
  await assert.rejects(
    r.tasks.command(
      {
        ...room,
        action: 'offer',
        op: 'duplicate',
        result: 'New review',
        criteria: 'Verify',
        paths: ['file'],
        base: r.base,
        review: true,
        reviewer: 'reviewer',
        checks: ['patch-space-v1'],
      },
      owner,
    ),
    /Another review/,
  );
  await r.db.withTaskIntegration(
    'alias',
    alias,
    async (guard) => {
      await guard({
        source: path.join(r.root, 'BRANCH'),
        target: alias,
        expected_head: sha,
        expected_base: 'main',
        reviewed: sha,
        strategy: 'ff-only',
      });
      r.git('-C', alias, 'merge', '--ff-only', sha);
      return { merged: true };
    },
    (task, merge) => r.tasks.reviews.authorizeMerge(task, merge),
  );
  assert.equal(r.git('rev-parse', 'HEAD'), sha);
  assert.equal(r.tasks.reviews.project({ id: r.id }).active, 0);
});

for (const linked of [false, true]) {
  test(`a withdrawn expired review requires a clean reclaim and fresh evidence, linked=${linked}`, async (t) => {
    const r = await setup(t, { linked });
    const sha = r.commit();
    const first = await r.submit(sha);
    await r.pass(sha);
    await r.act(owner, 'defer', { ...note, responsible: 'reviewer', due_at: Date.now() + 60000 });
    r.tasks.sql('UPDATE task_leases SET expires=? WHERE task=?').run(Date.now() - 1, r.id);
    await assert.rejects(r.act(owner, 'accept-ops', operations(sha)));
    await assert.rejects(r.act(r.author, 'claim'));
    await assert.rejects(r.act(owner, 'reconcile', note));
    await r.act(owner, 'reconcile', { ...note, confirm: true });
    const released = await r.read();
    assert.equal(released.status, 'blocked');
    assert.equal(released.lease, null);
    assert.ok(!released.review_detail.current);
    assert.equal(released.rework, first.artifact);
    await assert.rejects(r.act(r.issue('worker1'), 'claim'));
    r.git('-C', r.source, 'switch', '-qc', 'moved');
    await assert.rejects(r.act(r.author, 'claim'));
    assert.equal((await r.read()).lease, null);
    r.git('-C', r.source, 'switch', '-q', linked ? 'patch' : 'main');
    fs.writeFileSync(path.join(r.source, 'keep'), 'dirty');
    await assert.rejects(r.act(r.author, 'claim'));
    fs.unlinkSync(path.join(r.source, 'keep'));
    const grant = await r.act(r.author, 'claim');
    assert.notEqual(grant.generation, first.generation);
    assert.equal((await r.read()).status, 'accepted');
    const second = await r.submit(sha);
    assert.notEqual(second.artifact, first.artifact);
    const fresh = await r.read();
    assert.equal(fresh.review_detail.current.ready, false);
    assert.equal(fresh.review_detail.current.verified, false);
    assert.equal(fresh.review_detail.evidence.manifest.base, r.base);
    await assert.rejects(r.act(owner, 'complete', note));
    await r.pass(sha);
    await r.act(owner, 'accept-ops', operations(sha));
    await r.act(owner, 'complete', note);
    assert.equal((await r.read()).status, 'completed');
    assert.equal(r.git('-C', r.source, 'rev-parse', 'HEAD'), sha);
  });
}

test('an expired returned review cannot reclaim a revoked credential or a changed author', async (t) => {
  const r = await setup(t);
  const { artifact } = await r.submit(r.commit());
  await r.act(owner, 'revise', note);
  r.tasks.sql('UPDATE task_leases SET expires=? WHERE task=?').run(Date.now() - 1, r.id);
  await assert.rejects(r.act(r.author, 'claim'), /authority/);
  await r.act(owner, 'reconcile', { ...note, confirm: true });
  assert.equal((await r.read()).rework, artifact);
  r.db.revokeParticipantToken(r.author.tokenId);
  await assert.rejects(r.act(r.author, 'claim'));
  await assert.rejects(r.act(r.issue('worker1'), 'claim'));
  assert.equal((await r.read()).lease, null);
  await r.act(owner, 'transfer', { target: 'worker2', ...note });
  assert.ok(!(await r.read()).rework);
});

test('only a current, intact owner attestation can clear operations', async (t) => {
  const r = await setup(t);
  const sha = r.commit(),
    check = operations(sha);
  await r.submit(sha);
  await r.pass(sha);
  for (const actor of [r.author, r.reviewer]) await assert.rejects(r.act(actor, 'accept-ops', check), /permitted/);
  await assert.rejects(r.act(owner, 'accept-ops', note), /exact candidate/);
  for (const override of [
    { candidate: r.base },
    { outcome: 'failed' },
    { environment: '' },
    { check_id: ' ' },
    { observed: null },
  ])
    await assert.rejects(r.act(owner, 'accept-ops', { ...check, ...override }), /exact candidate|review field/);
  const request = r.request('accept-ops', check);
  const receipt = await r.tasks.command(request, owner);
  assert.deepEqual(await r.tasks.command(request, owner), receipt);
  await assert.rejects(r.act(owner, 'accept-ops', check), /operator evidence/);
  const { current, evidence } = (await r.read()).review_detail;
  assert.equal(current.ready, true);
  assert.equal(current.operational_digest, receipt.operational_digest);
  assert.match(receipt.operational_digest, /^[0-9a-f]{64}$/);
  for (const operational of [
    undefined,
    { by: 'local-owner', ...note },
    { ...evidence.operational, observed: 'Different observation' },
  ]) {
    r.tasks.reviews.save({ ...evidence, operational });
    const changed = (await r.read()).review_detail.current;
    assert.equal(changed.operational_invalid, true);
    assert.equal(changed.ready, false);
    await assert.rejects(r.act(owner, 'complete', note), /clearance/);
    await assert.rejects(r.act(owner, 'accept-ops', check), /operator evidence/);
  }
  r.tasks.reviews.save(evidence);
  await r.act(r.author, 'assert-check', {
    check_id: 'json-syntax-v1',
    outcome: 'failed',
    environment: 'external',
    started: 0,
    ended: 1,
    output_digest: '1'.repeat(64),
    ...note,
  });
  assert.ok((await r.read()).review_detail.current.blockers.some((b) => b.includes('Contrary')));
  await assert.rejects(r.act(owner, 'complete', note), /clearance/);
});
