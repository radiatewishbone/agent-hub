import { test } from 'node:test';
import assert from 'node:assert/strict';

import { accountKey } from '../src/runners/plan-limits.mjs';
import { planTeam } from '../src/runners/team-plan.mjs';
import { reviewLab } from './helpers/review-room.mjs';
import { probeRoom } from './helpers/probe-room.mjs';
import { runnerRoom, until } from './helpers/runner-room.mjs';

const room = { workspace: 'default', channel: 'general' };
const objective = {
  ...room,
  criteria: 'Accept zero',
  checks: 'Run import tests',
  edit: true,
  independent: true,
  mode: 'balanced',
  providers: [],
  pool: [],
  locks: {},
  risks: {},
};
function resources() {
  return {
    agents: Array.from({ length: 6 }, (_, i) => ({
      uid: `uid${i}`,
      id: `a${i}`,
      provider: i % 2 ? 'left' : 'right',
      model: `model${i}`,
      read: i > 0,
      write: !i,
      rates: { input: 6 - i, output: 9 },
    })),
    capacity: { slots: 2, limits: { left: 1, right: 1 } },
  };
}
const compare = (patch = {}, snapshot = resources()) => planTeam({ ...objective, ...patch }, snapshot);
const risks = { boundary: 'required', encoding: 'high', migration: 'low', retry: 'low' };
test('smallest team by coverage; margins, contention, alternate models and locks', () => {
  assert.equal(compare({ independent: false }).roles.length, 1);
  const plan = compare({ risks });
  assert.deepEqual(
    Object.values(plan.picks).map((i) => plan.alternatives[i].size),
    [3, 4, 6],
  );
  assert.equal(plan.roles[0].coordination, 750);
  assert.equal(plan.roles[3].deltaSeconds, 5);
  assert.ok(plan.roles[3].deltaUsd > 0);
  assert.equal(plan.alternatives[plan.picks.balanced].waves, 1);
  assert.equal(plan.alternatives[plan.picks.quality].waves, 2);
  assert.equal(compare().roles[1].model, 'model5');
  const fixed = compare({ locks: { review: 'a1' }, risks, size: 4 });
  assert.equal(fixed.roles[1].id, 'a1');
  assert.equal(fixed.roles.length, 4);
  assert.deepEqual(compare({ risks }), plan);
});
test('hard constraints never become optional; missing price is not zero', () => {
  for (const patch of [
    { size: 1 },
    { size: 3 },
    { budget: 0 },
    { deadline: 10 },
    { risks, size: 2 },
    { providers: ['left'] },
    { locks: { review: 'a0' } },
    { pool: ['a0'] },
    { locks: { lead: 'a1', review: 'a1' } },
  ])
    assert.ok(compare(patch).blockers.length);
  const x = resources();
  x.agents[0].rates = null;
  assert.equal(compare({}, x).alternatives[0].usd, null);
  assert.ok(compare({ budget: 100 }, x).blockers.length);
  x.agents[0].remaining = 0.0001;
  assert.ok(compare({}, x).blockers.length);
  x.agents[0].remaining = null;
  x.agents[0].uid = x.agents[1].uid;
  assert.ok(compare({ locks: { review: 'a1' } }, x).blockers.length);
  for (const patch of [
    { mode: 'faster' },
    { size: 0 },
    { locks: { unknown: 'a1' } },
    { risks: { extra: 'high' } },
    { budget: '1' },
  ])
    assert.throws(() => compare(patch));
});
test('exact seats explain omissions independently of rejected agents', () => {
  const x = resources();
  x.agents[1].remaining = 0.000001;
  const patch = { risks: { retry: 'high' }, size: 2 };
  assert.match(compare(patch, x).omitted[0].reason, /Mandatory roles fill/);
  assert.equal(compare({ ...patch, size: 3 }, x).omitted.length, 0);
});

test('unpriced task probes respect workflow and individual spending limits', () => {
  const x = resources();
  x.task = { paths: ['a'], mode: 'exclusive' };
  x.agents[0].provider = 'codex';
  Object.assign(x.agents[1], { provider: 'openai-compat', rates: null });
  const patch = { task: 'task', risks: { retry: 'required' } };
  assert.equal(compare(patch, x).roles.at(-1).id, 'a1');
  assert.match(compare({ ...patch, budget: 100 }, x).blockers.join(), /Task probes.*unknown.*ceiling/);
  const optional = { ...patch, budget: 100, risks: { retry: 'high' } };
  assert.match(compare(optional, x).omitted[0].reason, /Task probes.*unknown.*ceiling/);
  assert.match(compare({ ...optional, size: 3 }, x).blockers.join(), /Task probes.*unknown.*ceiling/);
  x.agents[1].remaining = 100;
  assert.match(compare(patch, x).blockers.join(), /Task probes.*unknown.*agent/);
});

test('offered child can draft a lead but needs acceptance before probes', async (t) => {
  const { runner, tasks, offer } = await probeRoom(t);
  const owner = { localOwner: true };
  const child = await tasks.command({
    ...room, op: 'child', action: 'offer', target: 'captain', result: 'Inspect', criteria: 'Report', dependencies: [offer.id],
  }, owner);
  const act = (id, action) => {
    const { revision, uid } = tasks.read({ ...room, id }, owner).task;
    return tasks.command({ ...room, id, op: action + id, action, revision, owner_uid: uid, note: 'Checked' },
      action === 'complete' ? owner : { boundAgent: 'captain' });
  };
  for (const action of ['accept', 'submit', 'complete']) await act(offer.id, action);
  const plan = (risks) => runner.planWorkflowWithEvidence({
    objective: { ...objective, task: child.id, edit: false, independent: false, risks },
  });
  assert.equal((await plan({})).roles.length, 1);
  assert.match((await plan({ retry: 'required' })).blockers.join(), /Accept.*prerequisites/);
  const optional = await plan({ retry: 'high' });
  assert.equal(optional.roles.length, 1);
  assert.match(optional.omitted[0].reason, /Accept.*prerequisites/);
  await act(child.id, 'accept');
  assert.equal((await plan({ retry: 'required' })).roles.length, 2);
  assert.equal(runner.store.history().length, 0);
});

async function setup(t) {
  const r = await runnerRoom(4);
  t.after(r.close);
  const {
    runner,
    hub: { db },
  } = r;
  const preview = (patch = {}) => {
    const x = { ...objective, ...patch };
    const p = runner.planWorkflow({ objective: x });
    return {
      ...p,
      draft: (change = {}) =>
        runner.planWorkflow({ objective: x, action: 'draft', expected: p.expected, expires: p.expires, ...change }),
    };
  };
  assert.throws(() => preview(), /unavailable/);
  assert.equal(db.getChannel('general'), null);
  db.ensureChannel('general');
  return { ...r, db, preview };
}
test('a nested team snapshot leaves the caller in control of its transaction', async (t) => {
  const { db, preview } = await setup(t);
  db.db.exec('BEGIN');
  try {
    db.ensureChannel('nested');
    preview({ channel: 'nested' });
    assert.throws(() => preview({ channel: 'missing' }), /unavailable/);
    assert.ok(db.getChannel('nested'));
  } finally {
    db.db.exec('ROLLBACK');
  }
  assert.equal(db.getChannel('nested'), null);
});

test('real room snapshot changes close the draft fence without allocating anything', async (t) => {
  const { runner, preview } = await setup(t);
  const p = preview();
  assert.equal(p.roles.length, 2);
  assert.deepEqual(p.draft().roles, p.roles);
  assert.throws(() => p.draft({ expires: Date.now() - 1 }), /Stale/);
  assert.throws(() => p.draft({ objective: { ...objective, criteria: 'changed' } }), /Stale/);
  runner.memoryConcurrencyCap = 1;
  assert.throws(() => p.draft(), /Stale/);
  const captain = runner.agents.get('captain');
  captain.current = {};
  assert.ok(preview().blockers.length);
  captain.current = null;
  const old = preview();
  runner.updateAgent('reviewer', { channels: ['other'] });
  assert.throws(() => old.draft(), /Stale/);
  assert.ok(preview().blockers.length);
  runner.updateAgent('reviewer', { channels: [], model: 'sonnet', dailyBudgetUsd: 0.00001 });
  assert.ok(preview().blockers.length);
  runner.updateAgent('reviewer', { dailyBudgetUsd: 100 });
  const valid = preview();
  assert.equal(valid.roles.length, 2);
  const run = runner.store.createRun({ agent_id: 'reviewer', channel: 'general', hop: 0 });
  runner.store.updateRun(run.id, { execution_at: new Date().toISOString(), ended_at: new Date().toISOString(), status: 'done' });
  assert.throws(() => valid.draft(), /Stale/);
  assert.ok(preview().blockers.length);
  assert.equal(runner.agents.size, 4);
});

test('probe waves use the selected accounts and memory, and changes invalidate a preview', async (t) => {
  const { runner, preview, root } = await setup(t);
  const request = {
    risks: { boundary: 'required', retry: 'required' },
    locks: { review: 'captain', boundary: 'worker1', retry: 'worker2' },
  };
  const shared = preview(request);
  const waves = (p) => p.alternatives[p.picks.balanced].waves;
  assert.equal(waves(shared), 2);
  assert.deepEqual(shared.roles.slice(2).map(r => r.wave), [1, 2]);
  assert.equal(shared.capacity.limits.codex, 1);
  assert.ok(shared.notices.some((n) => n.id === 'shared-login'));
  runner.updateAgent('worker2', { accountFolder: root + '/other' });
  assert.throws(() => shared.draft(), /Stale/);
  const separate = preview(request);
  assert.equal(waves(separate), 1);
  assert.deepEqual(separate.roles.slice(2).map(r => r.wave), [1, 1]);
  assert.equal(separate.capacity.limits.codex, 2);
  assert.equal(JSON.stringify(separate).includes(root), false);
  runner.memoryConcurrencyCap = 1;
  assert.throws(() => separate.draft(), /Stale/);
  const constrained = preview(request);
  assert.equal(waves(constrained), 2);
  assert.ok(constrained.notices.some((n) => n.id === 'memory-limit'));
  runner.memoryConcurrencyCap = null;
  const holder = runner.agents.get('captain');
  holder.queue.push({});
  try {
    const occupied = preview(request);
    assert.match(occupied.inventory.find((a) => a.id === 'worker1').reason, /occupied/);
    assert.equal(occupied.inventory.find((a) => a.id === 'worker2').reason, null);
  } finally {
    holder.queue.pop();
  }
  assert.equal(runner.store.history().length, 0);
});

test('an owner can constrain the shortlist and request analysis without changing the room', async (t) => {
  const { runner, preview, db } = await setup(t);
  const x = { pool: ['worker1', 'worker2'], providers: ['codex'], edit: false, locks: { lead: 'worker2', review: 'worker1' } };
  const p = preview(x);
  assert.deepEqual(
    p.draft().roles.map((r) => r.id),
    ['worker2', 'worker1'],
  );
  assert.throws(() => preview({ task: 'unknown' }));
  assert.throws(() => preview({ workspace: 'elsewhere' }), /unavailable/);
  db.setChannelMember('general', 'worker1', 'kick');
  assert.throws(() => p.draft(), /Stale/);
  assert.ok(preview(x).blockers.length);
  assert.equal(runner.store.history().length, 0);
  assert.equal(runner.agents.size, 4);
});

test('workflow setup and launch advise on a shared account without changing owner selections', async (t) => {
  const { runner } = await setup(t);
  const agents = ['builder', 'reviewer'].map((roleKey, i) => ({
    roleKey,
    id: 'new-' + roleKey,
    provider: 'codex',
    model: 'gpt-5.4',
    approvalMode: i ? 'read-only' : 'ask',
  }));
  const { health } = await runner.analyzeWorkflow({ roles: agents.map((a) => ({ ...a, key: a.roleKey, label: a.roleKey })) });
  assert.ok(health.checks.some((c) => c.id === 'shared-login' && c.severity === 'warn' && !c.fixId));
  const created = await runner.applyWorkflow({
    templateId: 'builder-reviewer',
    createChannel: true,
    channelName: 'new-room',
    agents,
  });
  assert.equal(created.kickoff_seq, null);
  assert.ok(created.notices.some((c) => c.id === 'shared-login'));
  assert.deepEqual(
    created.agents.map((a) => a.config.provider),
    ['codex', 'codex'],
  );
  assert.equal(runner.store.history().length, 0);
});

test('a fresh plan limit closes every affected seat and invalidates an earlier draft', async (t) => {
  const { runner, preview, root } = await setup(t);
  runner.updateAgent('worker2', { accountFolder: root + '/other' });
  const request = { edit: false, deadline: 130, locks: { lead: 'captain' } };
  const before = preview(request);
  assert.equal(before.roles.length, 2);
  const captain = runner.agents.get('captain').config;
  const reached = {
    id: 'five_hour',
    minutes: 300,
    label: '5-hour',
    at: new Date().toISOString(),
    resetsAt: new Date(Date.now() + 3600000).toISOString(),
  };
  runner.limits.record(captain, { windows: [{ ...reached, used: 100 }], reached });
  assert.equal(runner.limits.hitBy(captain, true).wholePlan, true);
  assert.throws(() => before.draft(), /Stale/);
  const updated = preview(request);
  assert.equal(updated.roles.length, 0);
  const reason = (id) => updated.inventory.find((a) => a.id === id).reason;
  assert.match(reason('captain'), /limit/);
  assert.match(reason('worker1'), /limit/);
  assert.equal(reason('worker2'), null);
  runner.limits.record(captain, { full: true, windows: [], reached: null });
  assert.throws(() => updated.draft(), /Stale/);
  assert.equal(preview(request).roles.length, 2);
  assert.equal(runner.store.history().length, 0);
});

test('owner preview and draft recheck protected task credentials and evidence without starting work', async (t) => {
  const r = await reviewLab();
  t.after(r.close);
  r.runner.updateAgent('worker1', { approvalMode: 'ask' });
  r.runner.updateAgent('reviewer', { approvalMode: 'read-only' });
  const before = await r.read();
  const login = await fetch(r.url + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: r.token }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const post = (extra = {}, auth = { cookie }) => fetch(r.url + '/api/runner/workflows/plan', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ objective: { ...objective, independent: false, task: r.id }, ...extra }),
  });
  assert.equal((await post({}, { authorization: 'Bearer ' + r.reviewer.token })).status, 403);
  const p = await (await post()).json();
  assert.deepEqual(p.roles?.map(a => a.id), ['worker1', 'reviewer'], JSON.stringify(p));
  assert.deepEqual(p.task.checks, before.checks);
  assert.ok(!JSON.stringify(p).includes(before.criteria));
  const draft = { action: 'draft', expected: p.expected, expires: p.expires };
  assert.equal((await post(draft)).status, 200);
  assert.deepEqual(await r.read(), before);
  r.db.revokeParticipantToken(r.reviewer.tokenId);
  assert.equal((await post(draft)).status, 409);
  assert.ok((await (await post()).json()).blockers.length);
  r.issue('reviewer');
  r.issue('worker1');
  r.db.revokeParticipantToken(r.author.tokenId);
  assert.ok((await (await post()).json()).blockers.length);
  assert.equal(r.runner.store.history().length, 0);
});

test('reserved agents, unresolved workspace effects and task attempts cannot be drafted', async (t) => {
  const { runner, preview, db } = await setup(t);
  const before = preview();
  const cut = { agent: 'captain', provider: 'codex', account: 'default' };
  runner.stopping.add(cut);
  const reason = (id) => preview().inventory.find(a => a.id === id).reason;
  try {
    assert.throws(() => before.draft(), /Stale/);
    assert.match(reason('captain'), /reserved/);
    assert.match(reason('worker1'), /occupied/);
    cut.effects = cut.incomplete = true;
    assert.match(reason('reviewer'), /workspace effects/);
    assert.equal(preview().roles.length, 0);
  } finally {
    runner.stopping.delete(cut);
  }
  db.db.prepare(`INSERT INTO task_attempts(run,task,revision,agent,uid,probe,queued,outcome)
    VALUES('lost','another',1,'captain',?,0,'now','uncertain')`).run(db.currentInstanceUid('captain'));
  assert.match(reason('captain'), /Unresolved/);
  assert.match(reason('worker1'), /occupied/);
});

test('native prerequisite and assignment changes invalidate ordinary task plans', async (t) => {
  const { runner } = await setup(t);
  const tasks = runner.runtime.tasks;
  const offer = (op, dependencies = []) => tasks.command({
    ...room, op, action: 'offer', target: 'worker1', result: 'Inspect', criteria: 'Report', dependencies,
  }, { localOwner: true });
  const { id } = await offer('parent');
  const child = await offer('child', [id]);
  const plan = (task, extra = {}) => runner.planWorkflowWithEvidence({
    objective: { ...objective, task, edit: false, independent: false }, ...extra,
  });
  assert.match((await plan(child.id)).blockers.join(), /Prerequisite/);
  const preview = await plan(id);
  assert.equal(preview.roles[0].id, 'worker1');
  await tasks.command({
    ...room, id, action: 'transfer', owner_uid: null, revision: preview.task.revision, target: 'worker2', op: 'transfer', note: 'Switch',
  }, { localOwner: true });
  await assert.rejects(plan(id, { action: 'draft', expected: preview.expected, expires: preview.expires }), /Stale/);
  assert.equal((await plan(id)).roles[0].id, 'worker2');
  assert.equal(runner.store.history().length, 0);
});

for (const late of [false, true]) test(`applied staffing probe · ${late ? 'changed during preparation' : 'one confirmed send'}`, async (t) => {
  const { runner, tasks, offer, requests } = await probeRoom(t);
  const { id, revision, owner_uid } = offer;
  const x = { ...objective, task: id, edit: false, locks: { retry: 'worker1' }, risks: { retry: 'required' } };
  const { expected, expires } = await runner.planWorkflowWithEvidence({ objective: x });
  const draft = { objective: x, expected, expires };
  const { applied, roles } = await runner.planWorkflowWithEvidence({ ...draft, action: 'draft' });
  const staffing = { ...draft, applied, risk: 'retry' };
  const role = roles.find((r) => r.key === 'retry');
  const note = role.question;
  const cmd = { ...room, id, revision, owner_uid, action: 'probe', target: 'worker1', op: 'send', note, staffing, confirm: true };
  const send = (patch = {}) => tasks.command({ ...cmd, ...patch }, { localOwner: true });
  await assert.rejects(send({ confirm: false }), /Confirm/);
  await assert.rejects(send({ staffing: { ...staffing, applied: expected } }), /applied/);
  await assert.rejects(send({ note: 'Other question' }), /applied/);
  await assert.rejects(send({ target: 'reviewer' }), /applied/);
  const worker = runner.agents.get('worker1');
  const cut = { agent: 'worker1', provider: 'openai-compat' };
  runner.stopping.add(cut);
  await assert.rejects(send(), /Stale/);
  runner.stopping.delete(cut);
  worker.authPaused = true;
  await assert.rejects(send(), /unavailable/);
  worker.authPaused = false;
  runner.memoryConcurrencyCap = 1;
  await assert.rejects(send(), /Stale/);
  runner.memoryConcurrencyCap = null;
  assert.equal(runner.store.history().length, 0);
  if (late) {
    const inspect = tasks.inspectRun.bind(tasks);
    tasks.inspectRun = async (...args) => {
      const value = await inspect(...args);
      runner.memoryConcurrencyCap = 1;
      return value;
    };
  }
  const receipt = await send();
  assert.deepEqual(await send(), receipt);
  await until(() => tasks.attempt(receipt.run).terminal);
  await assert.rejects(send({ op: 'again' }), /Stale/);
  assert.equal(runner.store.history().length, 1);
  assert.equal(requests.length, late ? 0 : 1, runner.store.getRun(receipt.run).error);
  if (!late) {
    assert.equal(requests[0].model, 'worker1');
    assert.ok(!requests[0].tools?.length);
    const prompt = requests[0].messages.at(-1).content;
    const assignment = JSON.parse(prompt.slice(prompt.indexOf('{')));
    assert.equal(assignment.question, note);
    assert.equal(assignment.investigation, 'retry');
    assert.equal(assignment.criteria, 'Report');
    assert.equal(assignment.deliverable, role.deliverable);
    assert.equal(assignment.stop, role.stop);
    assert.equal(assignment.advisory_seconds, role.seconds);
    const messages = JSON.stringify(requests[0].messages);
    assert.ok(!messages.includes(x.criteria));
    assert.ok(!messages.includes(x.checks));
  }
});

test('protected probe rejects changed access, credentials and a replacement behind the same handle', async (t) => {
  const r = await reviewLab();
  t.after(r.close);
  const { runner } = r;
  runner.updateAgent('worker1', { approvalMode: 'ask' });
  runner.updateAgent('reviewer', { approvalMode: 'read-only' });
  const worker = { id: 'specialist', provider: 'openai-compat', baseUrl: 'http://127.0.0.1:1/v1', model: 'synthetic' };
  runner.createAgent(worker);
  const x = { ...objective, task: r.id, independent: false, risks: { retry: 'required' } };
  const draft = async () => {
    const { expected, expires } = await runner.planWorkflowWithEvidence({ objective: x });
    const { roles, applied } = await runner.planWorkflowWithEvidence({ objective: x, action: 'draft', expected, expires });
    assert.deepEqual(roles.map((role) => role.id), ['worker1', 'reviewer', worker.id]);
    return r.request('probe', {
      confirm: true, target: worker.id, note: roles[2].question,
      staffing: { objective: x, risk: 'retry', expected, expires, applied },
    });
  };
  const owner = { localOwner: true };
  const first = await draft();
  await assert.rejects(r.tasks.command(first, r.author), /local owner/);
  const login = accountKey(runner.agents.get('worker1').config, runner.baseEnv);
  runner.codexLogins.set(login, { kind: 'api-key' });
  await assert.rejects(r.tasks.command(first, owner), /Stale/);
  runner.codexLogins.delete(login);
  r.db.revokeParticipantToken(r.reviewer.tokenId);
  await assert.rejects(r.tasks.command(first, owner), /Stale/);
  r.issue('reviewer');
  const second = await draft();
  runner.updateAgent(worker.id, { channels: ['other'] });
  await assert.rejects(r.tasks.command(second, owner), /Stale|unavailable/i);
  runner.updateAgent(worker.id, { channels: [] });
  const third = await draft();
  const uid = r.db.currentInstanceUid(worker.id);
  runner.deleteAgent(worker.id);
  runner.createAgent({ ...worker, reclaim: true });
  assert.notEqual(r.db.currentInstanceUid(worker.id), uid);
  await assert.rejects(r.tasks.command(third, owner), /Stale/);
  assert.equal(runner.store.history().length, 0);
  assert.equal((await r.read()).reviewer, 'reviewer');
});
