import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { emitUsageEvent } from '../src/runners/adapters/shared.mjs';
import { runnerRoom } from './helpers/runner-room.mjs';
import { executeTool } from '../src/mcp-core.mjs';
import { HubDB } from '../src/db.mjs';
import { RunnerStore } from '../src/runners/store.mjs';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';
import { restartBudget, rotationPlan, pressure, buildPrecompactedBrief } from '../src/runners/precompact.mjs';

test('Adaptive forecast needs comparable readings and complete cache accounting', () => {
  const sample = { contextUsed: 52000, contextWindow: 200000, model: 'm' };
  const prev = { ...sample, contextUsed: 36000 };
  const plan = (p, policy = 'adaptive') => rotationPlan({ ...sample, pressure: p }, {}, policy).shouldAutoRotate;
  const cold = pressure(sample, prev, { input: 52000, cached: 0, uncached: 52000, peak: { used: 54000 } });
  assert.equal(cold.peak, 54000);
  assert.equal(cold.forecast, 68000);
  assert.equal(plan(cold), true);
  assert.equal(plan({ ...cold, cached: 49000 }), false);
  assert.equal(plan(pressure(sample, prev, { input: 52000, cached: 0 })), false);
  assert.equal(pressure(sample, { ...prev, model: 'other' }, {}).forecast, null);
  assert.equal(pressure(sample, prev, { compactions: 1 }).forecast, null);
  assert.equal(pressure({ ...sample, contextWindow: 0 }, { ...prev, contextWindow: 0 }, {}).forecast, null);
  assert.equal(pressure(sample, { ...prev, contextUsed: -1 }, {}).forecast, null);
  assert.equal(pressure(null, null, {}).peak, null);
  assert.equal(pressure({ contextUsed: 0 }, null, {}).peak, 0);
  assert.equal(plan(null, '32k'), true);
  assert.equal(plan(null, 'default'), false);
  assert.equal(rotationPlan(sample, { autocompact: 50000 }, '96k').shouldAutoRotate, true);
});

test('Resuming a partial upgrade marks only sessions with unknown history', (t) => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const store = new RunnerStore(db);
  // An interrupted column upgrade or a legacy writer can leave an empty default.
  store.setSession('old', 'one', 'codex', 'opaque', '', 'general', null, 'before');
  store.setSession('new', 'two', 'codex', 'current', '', 'general', null, 'after', 'known');
  for (let i = 0; i < 2; i++) {
    store.migrate();
    assert.equal(store.getSession('old', 'general').source_stamp, 'legacy');
    assert.equal(store.getSession('new', 'general').source_stamp, 'known');
  }
});

test('A marker survives reopen without text; scope, private memory and stale actions fail closed', async (t) => {
  const r = await runnerRoom(2);
  t.after(r.close);
  const {
      runner,
      hub: { db },
    } = r,
    agent = 'captain',
    channel = 'general',
    workspace = 'default';
  const { uid } = runner.agents.get(agent).config;
  const question = db.postMessage({
    sender: 'human',
    channel,
    body: '@captain @reviewer compare',
    meta: { blind_compare: true, compare: true },
  });
  const hidden = db.postMessage({
    sender: agent,
    channel,
    body: 'SEALED_TEXT',
    reply_to: question.seq,
    meta: { blind_round_id: question.meta.blind_round.id },
  });
  db.pinMessage(hidden.seq, true);
  db.postMessage({ sender: 'human', channel, body: 'PRIVATE_TEXT', meta: { private: true } });
  const msg = db.postMessage({ sender: 'human', channel, body: 'Old instruction' });
  runner.store.setSession(uid, agent, 'codex', 'fake', '', channel, null, 'rev');
  const target = { uid, agent, workspace, channel, revision: 'rev' };
  const inspect = (extra) => runner.contextControl({ ...target, ...extra });
  const preview = inspect();
  assert.equal(preview.sources.length, 2);
  assert.doesNotMatch(JSON.stringify(preview), /TEXT|Old instruction/);
  assert.throws(() => inspect({ uid: runner.agents.get('reviewer').config.uid }));
  db.ensureChannel('other');
  assert.throws(() => inspect({ channel: 'other' }));
  const other = new HubDB(db.dbPath);
  t.after(() => other.close());
  other.editMessage(msg.seq, { body: 'Only current' });
  assert.throws(() => inspect({ action: 'policy', expected: preview.expected, policy: 'adaptive' }), /Evidence changed/);
  assert.equal(runner.contextPolicies.size, 0);
  await assert.rejects(runner.compactSession(agent, channel), /capacity/);
  runner.store.finishSessionTurn(uid, channel, 'fake', 'rev', {
    usage_live: { model: runner.agents.get(agent).config.model, contextWindow: 100000, contextWindowSource: 'provider' },
  });
  await runner.compactSession(agent, channel);
  const store = new RunnerStore(other);
  assert.ok(store.continuation(uid, channel, workspace));
  assert.ok(!store.continuation(uid, 'other', workspace));
  assert.ok(!store.continuation(uid, channel, 'other'));
  assert.ok(!store.continuation(runner.agents.get('reviewer').config.uid, channel, workspace));
  assert.doesNotMatch(JSON.stringify(store.listMemory(uid)), /TEXT|instruction|Only current/);
  const fresh = () => buildPrecompactedBrief({ db: other, agentId: agent, uid, channel, workspace });
  assert.match(fresh().content, /Only current/);
  assert.doesNotMatch(fresh().content, /TEXT|Old instruction/);
  other.deleteMessage(msg.seq);
  assert.doesNotMatch(fresh().content, /Only current/);
  db.setChannelMember(channel, agent, 'kick');
  assert.equal(fresh(), null);
  db.setChannelMember(channel, agent, 'add');
  assert.ok(fresh());
  await runner.deleteAgent(agent);
  runner.createAgent({ id: agent, provider: 'codex', reclaim: true });
  assert.equal(fresh(), null);
  assert.equal(store.history().length, 0);
});

test('only matching, exact capacity reports leave an 8192 token reserve', () => {
  for (const source of ['configured', 'provider', 'estimate', undefined]) {
    const reading = { contextWindow: 10000, contextWindowSource: source, model: 'a' };
    assert.equal(restartBudget(reading, 'a'), ['configured', 'provider'].includes(source) ? 1808 : 0);
    assert.equal(restartBudget(reading, 'b'), 0);
    assert.equal(restartBudget({ ...reading, contextWindow: 10000.5 }, 'a'), 0);
  }
});

for (const mode of ['edit', 'pin', 'delete', 'late', 'failure', 'estimate', 'no-window', 'access', 'stale-trigger', 'oversize']) {
  test('room continuation: ' + mode, async (t) => {
    const h = await seatLab(['alpha', 'beta'], { brain: async ({ n }) => ({ text: 'ok', ok: mode !== 'failure' || n !== 2 }) });
    t.after(h.close);
    const { runner, db } = h,
      st = runner.agents.get('alpha'),
      uid = st.config.uid;
    const saved = () => runner.store.getSession(uid, 'general');
    const first = h.say('alpha', 'original scope').message;
    await h.idle();
    const old = saved();
    assert.ok(old?.source_stamp);
    if (['estimate', 'no-window'].includes(mode)) {
      const usage = old.reading.usage_live;
      runner.store.finishSessionTurn(uid, 'general', old.session_id, old.context_revision, {
        usage_live: { ...usage, contextWindowSource: mode === 'estimate' ? 'estimate' : undefined },
      });
    }
    const before = saved();
    const edit = () => db.editMessage(first.seq, { body: 'revised scope' });
    if (mode === 'late') runner.onBeforeTurn = edit;
    else if (mode === 'pin') db.pinMessage(first.seq, true);
    else if (mode === 'delete') db.deleteMessage(first.seq);
    else edit();
    if (mode === 'access') runner.onBeforeTurn = () => db.setChannelMember('general', 'alpha', 'kick');
    if (mode === 'stale-trigger') runner.onBeforeTurn = ({ msg }) => db.editMessage(msg.seq, { body: 'different request' });
    h.say('alpha', mode === 'oversize' ? '界'.repeat(12000) : 'second request');
    await until(() => h.runs('alpha').length === 2 && h.runs('alpha')[1].ended_at);
    await h.idle();
    const result = h.runs('alpha')[1];
    assert.equal(runner.store.telemetry.summary(result.id).compactions, h.turns.length - 1);
    if (['edit', 'pin', 'delete', 'late'].includes(mode)) {
      assert.equal(result.status, 'done', result.error);
      assert.equal(h.turns.length, 2);
      if (mode === 'delete') assert.doesNotMatch(h.turns[1].text, /original scope/);
      else assert.match(h.turns[1].text, mode === 'pin' ? /original scope/ : /revised scope/);
      assert.notEqual(saved().session_id, before.session_id);
    } else {
      assert.equal(h.turns.length, mode === 'failure' ? 2 : 1, mode + ': ' + result.error);
      assert.notEqual(result.status, 'done');
      assert.equal(saved()?.context_revision, before.context_revision);
    }
  });
}

test('a manual restart carries a pinned agent reply beyond the recent chat limit', async (t) => {
  const h = await seatLab(['alpha', 'beta'], { brain: async () => ({ text: 'Cache writes race', ok: true }) });
  t.after(h.close);
  const { db, runner } = h;
  h.say('alpha', 'Investigate stale reads');
  await h.idle();
  const reply = db._stmt("SELECT seq FROM messages WHERE sender='alpha' AND body='Cache writes race'").get();
  db.pinMessage(reply.seq, true);
  const post = (body) => db.postMessage({ sender: 'alpha', channel: 'general', body });
  post('Old optional remark');
  for (let i = 0; i < 7; i++) post('Progress ' + i);
  await runner.compactSession('alpha', 'general');
  assert.equal(h.turns.length, 1);
  h.say('alpha', 'Continue');
  await h.idle();
  assert.equal(h.turns.length, 2);
  assert.match(h.turns[1].text, /\[pin\].*Cache writes race/);
  assert.doesNotMatch(h.turns[1].text, /Old optional remark/);
});

for (const stale of [false, true])
  test('a reviewed marker waits for a separate owner request' + (stale ? ' and rejects late edits' : ''), async (t) => {
    const h = await seatLab(['alpha', 'beta']);
    t.after(h.close);
    const { db, runner } = h;
    const { uid } = runner.agents.get('alpha').config;
    const channel = 'general',
      workspace = 'default';
    h.say('alpha', 'Keep this goal');
    await h.idle();
    const note = await runner.compactSession('alpha', channel);
    const marker = () => runner.store.pendingRestart(uid, channel, workspace);
    assert.throws(() => db.archiveMemoryNote(note.memory_id), /Restart markers/);
    const post = (body) => db.postMessage({ sender: 'human', channel, body });
    const old = post('Obsolete item '.repeat(2100)),
      correction = post('Only current instruction');
    const control = (extra) =>
      runner.contextControl({ agent: 'alpha', uid, channel, workspace, revision: marker().context_revision, ...extra });
    const { expected } = control({});
    const { draft } = control({
      action: 'preview',
      expected,
      exclusions: [{ seq: old.seq, reason: 'superseded', by: correction.seq }],
    });
    control({ action: 'confirm', expected, ...draft, confirm: true });
    assert.equal(h.turns.length, 1);
    if (stale) runner.onBeforeTurn = () => db.editMessage(correction.seq, { body: 'Changed requirement' });
    h.say('alpha', 'Continue once');
    await until(() => h.runs('alpha').length === 2 && h.runs('alpha')[1].ended_at);
    const result = h.runs('alpha')[1];
    const { restarts, compactions } = runner.store.telemetry.summary(result.id);
    assert.deepEqual([restarts, compactions], stale ? [0, 0] : [1, 1]);
    if (stale) {
      assert.equal(result.status, 'not_started');
      assert.equal(h.turns.length, 1);
      assert.ok(marker());
    } else {
      assert.equal(result.status, 'done', result.error);
      assert.equal(h.turns.length, 2);
      assert.match(h.turns[1].text, /Only current instruction/);
      assert.doesNotMatch(h.turns[1].text, /Obsolete item/);
      assert.equal(marker(), null);
    }
  });

test('cancelling during restart detachment wakes another account user without dispatching the cancelled request', async (t) => {
  const h = await seatLab(['alpha', 'beta']);
  const { runner, db } = h;
  const st = runner.agents.get('alpha');
  const first = h.say('alpha', 'original scope').message;
  await h.idle();
  db.pinMessage(first.seq, true);
  const held = gate();
  t.after(async () => {
    held.open();
    await h.close();
  });
  const stop = st.session.stop.bind(st.session);
  st.session.stop = async () => {
    await held.wait;
    return stop();
  };
  h.say('alpha', 'cancel this');
  await until(() => st.precompacting);
  h.say('beta', 'independent work');
  const id = st.precompacting.run_id;
  assert.equal(await runner.cancelRun(id), true);
  held.open();
  await h.idle();
  assert.deepEqual(
    h.turns.map((t) => t.id),
    ['alpha', 'beta'],
  );
  assert.equal(runner.store.getRun(id).error_kind, 'cancelled');
});

test('only exact readings trigger a percentage restart, even when the meter rounds up', () => {
  const plan = (contextUsed, contextWindowSource = 'provider') =>
    rotationPlan({ contextUsed, contextWindow: 200000, contextWindowSource, contextPct: 92 }, {});
  assert.equal(plan(183999).shouldAutoRotate, false);
  assert.equal(plan(184000).shouldAutoRotate, true);
  assert.equal(plan(184000, 'estimate').shouldAutoRotate, false);
});

test('an agent correction cannot supply a missing human goal after editing a completed request', async (t) => {
  const { hub, runner, close } = await runnerRoom(2);
  t.after(close);
  const tool = (agent, name, args) => executeTool(hub.runtime, name, { channel: 'general', ...args }, agent, null, { boundAgent: agent });
  const post = async (body, revision, extra) => (await tool('reviewer', 'hub_post', {
    body, to: ['captain'], delivery_mode: 'queue', revision: revision.repeat(40), ...extra,
  })).message;
  const parent = (await tool('captain', 'hub_post', { body: 'Review the seam', to: ['reviewer'], wake: false })).message;
  const first = await post('PASS', 'a', { reply_to: parent.seq, intent: 'review', terminal: true });
  const run = (msg) => runner.store.history({ trigger: msg.seq })[0];
  await until(() => run(first)?.status === 'done');
  const body = 'Undo the tile, the seam is misaligned';
  await tool('reviewer', 'hub_edit', { seq: first.seq, body });
  const correction = await post(body, 'b', { reply_to: parent.seq, intent: 'finding' });
  await until(() => run(correction)?.ended_at);
  const { status, block_code, dispatched_at, error } = runner.store.getRun(run(correction).id);
  assert.deepEqual([status, block_code, dispatched_at], ['not_started', 'restart_stopped', null]);
  assert.match(error, /visible human goal.*context meter/i);
});

test('deleting the last goal leaves a conditional restart for a new human request', async (t) => {
  const h = await seatLab(['alpha', 'beta']);
  t.after(h.close);
  const first = h.say('alpha', 'Old scope').message;
  await h.idle();
  h.db.deleteMessage(first.seq);
  const { instance_uid: uid, revision } = h.runner.channelContext('general').contexts.find((c) => c.agent_id === 'alpha');
  const view = h.runner.contextControl({ uid, revision, agent: 'alpha', channel: 'general', workspace: 'default' });
  assert.ok(view.armed);
  assert.match(view.reason, /human goal/);
  h.say('alpha', 'New scope');
  await h.idle();
  assert.match(h.turns[1].text, /Background pre-compacted/);
  assert.doesNotMatch(h.turns[1].text, /Old scope/);
});

for (const mode of ['cancel', 'edit', 'waiting']) {
  test('restart excludes queued originals and other recipients: ' + mode, async (t) => {
    const held = gate();
    const h = await seatLab(['alpha', 'beta'], {
      brain: async ({ n }) => {
        if (n === 1) await held.wait;
        return { text: 'ok' };
      },
    });
    t.after(async () => {
      held.open();
      await h.close();
    });
    const { runner, db, turns } = h;
    const goal = h.say('alpha', 'Original goal').message;
    await until(() => turns.length);
    const queue = (body) => h.say('alpha', body, { meta: { mode: 'queue' } }).message;
    const old = queue('OBSOLETE');
    const item = runner.listQueue('alpha')[0];
    if (mode === 'cancel') await runner.cancelRun(item.run_id);
    if (mode === 'edit') runner.updateQueuedTurn('alpha', item.id, { text: 'REPLACED' });
    if (mode === 'waiting') {
      db.pinMessage(goal.seq, true);
      queue('FUTURE_TASK');
    }
    held.open();
    await h.idle();
    if (mode === 'waiting') {
      assert.match(turns[1].text, /Background pre-compacted/);
      assert.doesNotMatch(turns[1].text, /FUTURE_TASK/);
      assert.match(turns[2].text, /FUTURE_TASK/);
      return;
    }
    if (mode === 'edit') assert.match(turns[1].text, /REPLACED/);
    h.say('beta', 'BETA_ONLY_TASK');
    await h.idle();
    db.pinMessage(old.seq, true);
    h.say('alpha', 'Keep going');
    await h.idle();
    if (mode === 'edit') {
      assert.equal(h.runs('alpha').at(-1).status, 'not_started');
      assert.equal(turns.filter((x) => x.id === 'alpha').length, 2);
      await runner.resetSession('alpha', 'general');
      h.say('alpha', 'Start clean');
      await h.idle();
      assert.match(turns.at(-1).text, /Start clean/);
    } else assert.match(turns.at(-1).text, /Original goal/);
    assert.doesNotMatch(turns.at(-1).text, /OBSOLETE|BETA_ONLY_TASK/);
  });
}

test('a reply cannot reintroduce work for another recipient during restart', async (t) => {
  const h = await seatLab(['alpha', 'beta']);
  t.after(h.close);
  const goal = h.say('alpha', 'Retain this goal').message;
  await h.idle();
  const other = h.say('beta', 'Only for beta').message;
  await h.idle();
  h.db.pinMessage(goal.seq, true);
  h.say('alpha', 'Continue', { reply_to: other.seq });
  await h.idle();
  assert.equal(h.runs('alpha').at(-1).status, 'not_started');
  assert.equal(h.turns.length, 2);
});

test('a failed request stays out of a pending restart after reopening the room', async (t) => {
  let h = await seatLab(['alpha', 'beta'], { brain: async ({ n }) => ({ text: 'ok', ok: n !== 2 }) });
  t.after(() => h.close());
  h.say('alpha', 'Original scope');
  await h.idle();
  await h.runner.compactSession('alpha', 'general');
  h.say('alpha', 'Failed request');
  await h.idle();
  await h.close({ keep: true });
  h = await seatLab([], { dir: h.root });
  h.say('alpha', 'Next request');
  await until(() => h.turns.length);
  await h.idle();
  assert.match(h.turns[0].text, /Original scope/);
  assert.doesNotMatch(h.turns[0].text, /Failed request/);
});

test('pending restarts follow a renamed channel and clear on reset or deletion', async (t) => {
  const h = await seatLab(['alpha', 'beta'], { channels: ['side'] });
  t.after(h.close);
  const { runner, db } = h;
  const { uid } = runner.agents.get('alpha').config;
  const marker = (channel) => runner.store.pendingRestart(uid, channel, 'default');
  h.say('alpha', 'Retain this constraint', { channel: 'side' });
  await h.idle();
  await runner.compactSession('alpha', 'side');
  db.renameChannel('side', 'changed');
  runner.onChannelRenamed('side', 'changed');
  db.ensureChannel('side');
  assert.ok(marker('changed'));
  assert.equal(marker('side'), null);
  h.say('alpha', 'Continue', { channel: 'changed' });
  await h.idle();
  assert.match(h.turns.at(-1).text, /Retain this constraint/);
  await runner.compactSession('alpha', 'changed');
  h.say('alpha', 'Different goal', { channel: 'side' });
  await h.idle();
  assert.doesNotMatch(h.turns.at(-1).text, /Background pre-compacted/);
  await runner.compactSession('alpha', 'side');
  db.deleteChannel('side');
  assert.equal(marker('side'), null);
  assert.ok(marker('changed'));
  await runner.resetSession('alpha');
  assert.equal(marker('changed'), null);
});

for (const mode of ['inline', 'stored', 'changed', 'missing']) {
  test('restart verifies whole files: ' + mode, async (t) => {
    const h = await seatLab(['alpha', 'beta']);
    t.after(h.close);
    const file = { name: 'limits.txt', content: 'FORBID_OMEGA', size: 12, mime: 'text/plain' };
    if (mode !== 'inline') {
      file.id = h.db.saveAttachment({ filename: file.name, mime: file.mime, size: file.size, text_preview: file.content }).id;
    }
    const goal = h.say('alpha', 'Follow the attached restrictions', { meta: { attachments: [file] } }).message;
    await h.idle();
    h.db.pinMessage(goal.seq, true);
    if (mode === 'changed') h.db._stmt('UPDATE attachments SET text_preview=? WHERE id=?').run('changed', file.id);
    h.say('alpha', 'Continue', mode === 'missing' ? { files: ['unavailable.txt'] } : {});
    await h.idle();
    if (mode === 'missing' || mode === 'changed') {
      assert.equal(h.turns.length, 1);
      assert.equal(h.runs('alpha').at(-1).status, 'not_started');
      await h.runner.resetSession('alpha');
      h.say('alpha', 'New goal');
      await h.idle();
      assert.equal(h.turns.length, 2);
    } else assert.match(h.turns[1].text, /FORBID_OMEGA/);
  });
}

test('older unbound compaction text cannot crowd an eligible memory out of a one-item page', (t) => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const store = new RunnerStore(db);
  for (const source of ['manual', 'compaction', 'compact:old']) {
    store.addMemory({ agent_id: 'worker', owner_uid: 'one', source, content: 'sample ' + source });
  }
  for (const memoryFts of new Set([store.memoryFts, false])) {
    store.memoryFts = memoryFts;
    for (const query of ['', 'sample']) {
      assert.deepEqual(store.listMemory('one', { query, limit: 1 }).map((r) => r.content), ['sample manual']);
    }
  }
});

test('Only a completed retry restores the original restriction for its recipient', async (t) => {
  const h = await seatLab(['alpha', 'beta'], {
    brain: async ({ id, n }) => id === 'alpha' && n === 3 ? { text: 'done' } : { ok: false, error: 'synthetic failure' },
  });
  t.after(h.close);
  const guard = h.say(['alpha', 'beta'], 'KEEP_ORIGINAL').message;
  await h.idle();
  const brief = (agentId) => buildPrecompactedBrief({
    db: h.db, channel: 'general', agentId, uid: h.runner.agents.get(agentId).config.uid, exact: true,
  }).content;
  for (let i = 0; i < 2; i++) {
    assert.doesNotMatch(brief('alpha'), /KEEP_ORIGINAL/);
    h.runner.retryRun(h.runs('alpha').at(-1).id);
    await h.idle();
  }
  h.db.pinMessage(guard.seq, true);
  assert.doesNotMatch(brief('beta'), /KEEP_ORIGINAL/);
  assert.match(brief('alpha'), /KEEP_ORIGINAL/);
});

test('A known window without occupancy permits reconstruction and leaves the meter empty', async (t) => {
  const h = await seatLab(['alpha', 'beta']);
  t.after(h.close);
  const factory = h.runner.sessionFactory;
  h.runner.sessionFactory = (...args) => {
    const session = factory(...args);
    session.prependListener('turn_end', (result) => {
      delete result.contextUsed;
      result.lastStepUsage = null;
    });
    return session;
  };
  const goal = h.say('alpha', 'KEEP_GOAL').message;
  await h.idle();
  assert.equal(h.runner.channelContext('general').contexts[0].usage_live, null);
  h.db.pinMessage(goal.seq, true);
  await h.runner.compactSession('alpha', 'general');
  assert.equal(h.runner.channelContext('general').contexts[0].usage_live, null);
  h.say('alpha', 'Continue');
  await h.idle();
  assert.equal(h.turns.length, 2);
  assert.match(h.turns[1].text, /Background pre-compacted[\s\S]*KEEP_GOAL/);
});

for (const mode of ['late edit', 'replacement', 'provider', 'provider without input', 'provider zero', 'continuous']) {
  test('live and saved forecast respect history boundaries: ' + mode, async (t) => {
    const h = await seatLab(['alpha', 'beta']);
    t.after(h.close);
    const { runner } = h;
    const factory = runner.sessionFactory;
    const live = [];
    runner.sessionFactory = (...args) => {
      const session = factory(...args);
      session.prependListener('turn_end', (result) => {
        const n = h.turns.length;
        const sample = (contextUsed) => session.emit('usage', {
          contextUsed, model: result.model, contextWindow: result.contextWindow, contextWindowSource: 'provider',
        });
        if (n === 2 && mode === 'replacement') {
          session.sessionId = result.sessionId = 'replacement';
          session.emit('session', { sessionId: result.sessionId });
        }
        if (n === 2 && mode.startsWith('provider')) {
          sample(79000);
          session.emit('context_compacted', { automatic: true });
        }
        if (n === 2 && mode === 'provider without input') {
          delete result.contextUsed;
          result.lastStepUsage = { output_tokens: 2 };
          emitUsageEvent(session, { model: result.model, usage: result.lastStepUsage });
        } else {
          result.contextUsed = [36000, mode === 'provider zero' ? 0 : 52000, 56000][n - 1];
          sample(result.contextUsed);
        }
        live.push(runner.liveRuns()[0].usage_live);
      });
      return session;
    };
    const first = h.say('alpha', 'initial goal').message;
    await h.idle();
    if (mode === 'late edit') {
      const file = path.join(h.root, 'stage.txt');
      await fs.writeFile(file, 'READ_STAGE');
      const open = fs.open;
      t.mock.method(fs, 'open', async (...args) => {
        const handle = await open(...args);
        if (args[0] === file) h.db.editMessage(first.seq, { body: 'corrected goal' });
        return handle;
      });
      h.say('alpha', 'second', { files: ['stage.txt'] });
    } else h.say('alpha', 'second');
    await h.idle();
    if (mode === 'late edit') {
      assert.match(h.turns[1].text, /corrected goal/);
      assert.match(h.turns[1].text, /READ_STAGE/);
      assert.doesNotMatch(h.turns[1].text, /initial goal/);
    }
    const saved = () => runner.channelContext('general').contexts[0].usage_live;
    const used = mode === 'provider without input' ? null : mode === 'provider zero' ? 0 : 52000;
    const forecast = mode === 'continuous' ? 68000 : null;
    for (const usage of [live[1], saved()]) {
      assert.equal(usage.contextUsed, used);
      assert.equal(usage.pressure.peak, mode.startsWith('provider') ? 79000 : 52000);
      assert.equal(usage.pressure.forecast, forecast);
    }
    const { accounting } = h.runs('alpha')[1];
    assert.equal(accounting.restarts, mode === 'late edit' ? 1 : 0);
    assert.equal(accounting.compactions, mode.startsWith('provider') ? 1 : accounting.restarts);
    assert.equal(accounting.current?.used ?? null, used);
    h.say('alpha', 'third');
    await h.idle();
    for (const usage of [live[2], saved()]) assert.equal(usage.pressure.forecast, used ? 60000 : null);
  });
}
