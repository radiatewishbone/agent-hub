import assert from 'node:assert/strict';
import test from 'node:test';
import { executeTool } from '../src/mcp-core.mjs';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

const room = async (t, brain) => {
  const h = await seatLab(['lead', 'first', 'second'], { brain });
  t.after(() => h.close());
  return h;
};
const read = async (h, who = 'lead', auth = { boundAgent: who }) =>
  (await executeTool(h.hub.runtime, 'hub_overview', { agent: who, execution_channel: 'general' }, who, null, auth)).execution
    .requests;

test('short final adds a reviewer without waking the original twice', async (t) => {
  const h = await room(t, async ({ id }) => {
    if (id !== 'lead') return { text: 'checked' };
    h.as('lead', 'first', 'Please inspect the edits.');
    return { text: 'Done. @first @second please review' };
  });
  h.say('lead');
  await h.idle();
  assert.deepEqual(h.turns.map((x) => x.id).sort(), ['first', 'lead', 'second']);
});

for (const mode of ['silent', 'failed', 'hop', 'stopped'])
  test(`review: ${mode} is not approval or a wake`, async (t) => {
    const g = gate();
    const h = await room(t, async () => {
      await g.wait;
      if (mode === 'hop') return { text: '@lead checked' };
      return mode === 'failed' ? { ok: false, error: 'failed' } : { text: 'PASS' };
    });
    const { message } = h.as('lead', 'first', 'Review this');
    await until(() => h.live().includes('first'));
    assert.equal((await read(h))[0].outcome, 'waiting');
    if (mode === 'stopped') h.runner.interrupt('first');
    if (mode === 'hop') h.runner.agents.get('first').current.hop = h.runner.maxHops - 1;
    g.open();
    await h.idle();
    const [row] = await read(h);
    assert.equal(row.request, message.seq);
    assert.equal(row.run, h.runs('first')[0].id);
    assert.equal(row.outcome, { silent: 'completed', failed: 'failed', stopped: 'stopped', hop: 'completed' }[mode]);
    if (mode === 'hop') assert.equal(row.return_path, 'max_hops_reached');
    assert.equal(row.approval, 'not established');
    assert.deepEqual(
      h.runner.execution().requests.filter((x) => x.request === message.seq),
      [row],
    );
    assert.deepEqual(await read(h, 'second'), []);
    assert.deepEqual(await read(h, 'lead', { boundAgent: 'lead', managedProof: { uid: 'old' } }), []);
    assert.equal(h.turns.length, 1);
    h.db.editMessage(message.seq, { body: 'changed' });
    assert.deepEqual(await read(h), []);
  });

test('refusal remains inspectable without a run; deleting request removes the indication', async (t) => {
  const h = await room(t);
  const { message } = h.as('lead', 'first', 'Review', { meta: { hop: h.runner.maxHops } });
  const [row] = await read(h);
  assert.equal(row.outcome, 'refused');
  assert.equal(row.reason, 'max_hops_reached');
  h.db.deleteMessage(message.seq);
  assert.deepEqual(await read(h), []);
  assert.equal(h.turns.length, 0);
});

test('reply edits and instance change cannot supply an outcome', async (t) => {
  const h = await room(t);
  h.as('lead', 'first');
  await h.idle();
  const [r] = await read(h);
  assert.ok(r.reply);
  h.db.editMessage(r.reply, { body: 'replacement' });
  assert.deepEqual(await read(h), []);
  h.as('lead', 'second');
  await h.idle();
  assert.equal((await read(h)).length, 1);
  h.runner.deleteAgent('second');
  h.runner.createAgent({ id: 'second', provider: 'codex', reclaim: true });
  assert.deepEqual(await read(h), []);
});

test('durable one-per-target row; revision is a request, not a verdict', async (t) => {
  const h = await seatLab(['lead', 'first']);
  const { message } = h.as('lead', 'first', 'Please review', { meta: { revision: 'v17' } });
  await h.idle();
  const [row] = await read(h);
  assert.equal(row.requested_revision, 'v17');
  h.runner.requests.record(message, [{ agent: 'first', status: 'blocked' }]);
  assert.deepEqual(await read(h), [row]);
  await h.close({ keep: true });
  const next = await seatLab([], { dir: h.root });
  t.after(() => next.close());
  assert.deepEqual(await read(next), [row]);
  assert.equal(next.turns.length, 0);
  next.db.deleteMessage(row.reply);
  assert.deepEqual(await read(next), []);
});

test('unconfirmed stop after restart stays unknown and does not retry', async (t) => {
  const h = await seatLab(['lead', 'first'], { brain: () => gate().wait });
  h.as('lead', 'first');
  await until(() => h.live().length);
  h.runner.agents.get('first').session.stop = () => false;
  await h.close({ keep: true });
  const next = await seatLab([], { dir: h.root });
  t.after(() => next.close());
  assert.equal((await read(next))[0].outcome, 'unknown');
  assert.equal(next.turns.length, 0);
});

for (const fallback of [true, false])
  test(`a queued budget refusal distinguishes an accepted handoff: ${fallback}`, async (t) => {
    const h = await room(t);
    if (fallback) h.runner.updateAgent('first', { fallbackAgents: ['second'] });
    h.runner.pause();
    h.as('lead', 'first', 'Please review this change');
    h.runner.agents.get('first').budgetPaused = true;
    h.runner.resume();
    await h.idle();
    const [row] = await read(h);
    assert.equal(row.outcome, fallback ? 'handed_off' : 'refused');
    assert.equal(row.reason, fallback ? 'budget_handoff' : 'budget_paused');
    assert.equal(h.runs('second').length, fallback ? 1 : 0);
    if (fallback) assert.throws(() => h.runner.retryRun(row.run), /Already handed off/);
  });

test('a managed request inspection is tied to the original live turn and scope', async (t) => {
  const g = gate();
  const h = await room(t, async ({ id }) => {
    if (id === 'lead') await g.wait;
    return { text: 'Checked' };
  });
  h.say('lead');
  await until(() => h.live().includes('lead'));
  const lead = h.runner.agents.get('lead');
  const auth = { boundAgent: 'lead', managedProof: { uid: lead.config.uid, run: lead.current.run_id } };
  h.as('lead', 'first');
  try {
    assert.equal((await read(h, 'lead', auth)).length, 1);
    assert.deepEqual(await read(h, 'lead', {}), []);
    assert.deepEqual(await read(h, 'lead', { ...auth, managedProof: { ...auth.managedProof, run: 'previous' } }), []);
  } finally {
    g.open();
  }
  await h.idle();
  assert.deepEqual(await read(h, 'lead', auth), []);
  h.db.setChannelMember('general', 'first', 'kick');
  assert.deepEqual(await read(h), []);
});

for (const mode of ['accepted', 'failed', 'refused', 'replaced'])
  test('in-run quota handoff: ' + mode, async (t) => {
    const h = await room(t, async ({ id }) =>
      id === 'first'
        ? { ok: false, error: '429 rate limit exceeded' }
        : mode === 'failed'
          ? { ok: false, error: 'failed' }
          : { text: 'Delivered' },
    );
    h.runner.updateAgent('first', { fallbackAgents: ['second'] });
    if (mode === 'refused') h.runner.agents.get('second').recentRuns = Array(250).fill(Date.now());
    const { message } = h.as('lead', 'first', 'Review revision seven');
    await h.idle();
    if (mode === 'replaced') {
      h.runner.deleteAgent('second');
      h.runner.createAgent({ id: 'second', provider: 'codex', reclaim: true });
    }
    const row = (await read(h)).find((x) => x.request === message.seq);
    assert.equal(
      row.outcome,
      { accepted: 'handed_off', failed: 'failed', refused: 'failed', replaced: 'unknown' }[mode],
    );
    assert.equal(h.runs('first')[0].status, 'error');
    if (mode === 'refused') {
      assert.equal(h.runs('second').length, 0);
      assert.equal(
        h.db.readMessages({ channel: 'general', limit: 20 }).some((m) => m.kind === 'handoff'),
        false,
      );
      assert.notEqual(row.reason, 'quota_handoff');
    } else {
      assert.equal(row.reason, 'quota_handoff');
      assert.throws(() => h.runner.retryRun(row.run), /Already handed off/);
      assert.deepEqual(
        h.turns.map((t) => t.id),
        ['first', 'second'],
      );
    }
  });

for (const mode of ['status', 'exact', 'extra', 'revision'])
  test('addressed closing message: ' + mode, async (t) => {
    let prior;
    const h = await room(t, async ({ id }) => {
      if (id !== 'lead') return { text: 'Done' };
      const earlier =
        mode === 'status'
          ? 'Check whether you are online'
          : mode === 'revision'
            ? 'Check the edits'
            : '@first Review revision seven';
      prior = h.as('lead', 'first', earlier, mode === 'revision' ? { meta: { revision: 'v1' } } : {}).message.seq;
      return {
        text:
          mode === 'exact'
            ? earlier
            : mode === 'extra'
              ? '@first,@second Review revision seven'
              : 'Done. @first please review',
      };
    });
    h.say('lead', 'Implement revision seven');
    await h.idle();
    const posts = h.db.readMessages({ channel: 'general', limit: 20 }).filter((m) => m.sender === 'lead');
    const rows = await read(h);
    if (mode === 'exact') {
      assert.equal(posts.length, 1);
      assert.equal(h.runs('lead')[0].reply_seq, prior);
      assert.equal(rows.length, 1);
    } else {
      assert.equal(posts.length, 2);
      assert.equal(rows.length, 2);
      assert.ok(rows.some((r) => r.request === posts.at(-1).seq && r.outcome === 'completed'));
    }
    assert.equal(h.runs('first').length, ['status', 'revision'].includes(mode) ? 2 : 1);
    assert.equal(h.runs('second').length, mode === 'extra' ? 1 : 0);
  });

for (const decision of ['drop', 'edit', 'approve', 'missing'])
  test('return path follows reverse relay: ' + decision, async (t) => {
    const h = await room(t, async ({ id }) => ({ text: id === 'first' ? '@lead findings available' : 'ack' }));
    h.db.setChannelRelayMode('general', 'review');
    const { message } = h.as('lead', 'first', 'Review revision seven');
    const next = () => h.db.listPendingRelays({ channel: 'general', status: 'pending' })[0];
    h.runner.approveRelay(next().id);
    await h.idle();
    assert.equal((await read(h))[0].return_path, 'pending_relay');
    if (decision === 'missing') h.db.db.prepare('DELETE FROM pending_relays WHERE id=?').run(next().id);
    else if (decision === 'drop') h.runner.dropRelay(next().id);
    else {
      h.runner.approveRelay(next().id, { edited_body: decision === 'edit' ? 'other instruction' : '' });
      await h.idle();
    }
    assert.equal(next(), undefined);
    const row = (await read(h))[0];
    assert.equal(
      row.return_path,
      { drop: 'dropped', edit: 'edited', approve: 'queued', missing: 'unconfirmed' }[decision],
    );
    assert.deepEqual(
      row,
      h.runner.execution().requests.find((r) => r.request === message.seq),
    );
  });

for (const end of ['done', 'transfer', 'failed'])
  test('automatic model retry follows the accepted run across restart: ' + end, async (t) => {
    const h = await seatLab(['lead', 'first', 'second'], {
      brain: async ({ id, n }) => {
        if (id === 'first' && (n === 1 || end === 'transfer')) return { ok: false, error: '429 rate limit exceeded' };
        return end === 'failed' ? { ok: false, error: 'failed' } : { text: 'Reviewed' };
      },
    });
    h.runner.updateAgent('first', { fallbackModels: ['gpt-5.3-codex'], fallbackAgents: ['second'] });
    h.as('lead', 'first', 'Review this change');
    await h.idle();
    const [original, retry] = h.runs('first');
    const [row] = await read(h);
    assert.equal(row.run, original.id);
    assert.equal(row.outcome, { done: 'completed', transfer: 'handed_off', failed: 'failed' }[end]);
    assert.equal(original.status, 'error');
    assert.match(h.runner.store.getRun(original.id).error, /429/);
    assert.deepEqual(h.runner.store.runSources(retry.id), h.runner.store.runSources(original.id));
    assert.throws(() => h.runner.retryRun(original.id), /Already retried/);
    if (end === 'done') assert.equal(row.reply, retry.reply_seq);
    if (end === 'transfer') {
      assert.equal(row.reason, 'quota_handoff');
      assert.throws(() => h.runner.retryRun(retry.id), /handed off/);
    }
    assert.equal(h.turns.length, end === 'transfer' ? 3 : 2);
    await h.close({ keep: true });
    const next = await seatLab([], { dir: h.root });
    t.after(() => next.close());
    assert.deepEqual(await read(next), [row]);
    assert.throws(() => next.runner.retryRun(original.id, { confirm: true }), /Already retried/);
    if (end === 'failed') {
      next.runner.retryRun(retry.id);
      await next.idle();
      assert.equal(next.turns.length, 1);
      assert.throws(() => next.runner.retryRun(retry.id), /not retryable/);
    } else {
      const sql = next.runner.store.db;
      sql.prepare('UPDATE runner_request_handoffs SET successor=original WHERE original=?').run(original.id);
      assert.equal((await read(next))[0].outcome, 'unknown');
      sql.prepare('DELETE FROM runner_request_handoffs WHERE original=?').run(original.id);
      assert.equal((await read(next))[0].outcome, 'unknown');
      assert.throws(() => next.runner.retryRun(original.id), /Already retried/);
      assert.equal(next.turns.length, 0);
    }
  });

test('an automatic retry with a refused link is not queued or reported as accepted', async (t) => {
  const h = await room(t, async () => ({ ok: false, error: '429 rate limit exceeded' }));
  h.runner.updateAgent('first', { fallbackModels: ['gpt-5.3-codex'] });
  h.runner.store.db.exec(`CREATE TRIGGER refuse_link BEFORE INSERT ON runner_request_handoffs
    BEGIN SELECT RAISE(ABORT, 'refuse'); END`);
  h.as('lead', 'first');
  await h.idle();
  const [row] = await read(h);
  assert.equal(row.outcome, 'failed');
  assert.equal(h.runs().length, 1);
  assert.equal(h.turns.length, 1);
  h.runner.store.db.exec('DROP TRIGGER refuse_link');
  h.runner.updateAgent('first', { fallbackModels: [] });
  h.runner.retryRun(row.run);
  await h.idle();
  assert.equal(h.turns.length, 2);
});

test('scheduled plan recovery owns the turn until reset and follows the resumed answer', async (t) => {
  const { readCodexLimits } = await import('../src/runners/plan-limits.mjs');
  const h = await seatLab(['lead', 'first', ['second', 'claude']], {
    brain: async () => ({ text: 'partial', ok: false, error: '429 rate limit exceeded' }),
  });
  h.runner.updateAgent('first', { fallbackAgents: ['second'] });
  h.runner.agents.get('second').recentRuns = Array(250).fill(Date.now());
  const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 };
  const limits = readCodexLimits({ ordinaryUsageAllowed: false, rateLimits: { limitId: 'codex', primary } }, Date.now());
  h.runner.limits.record(h.runner.agents.get('first').config, limits);
  h.as('lead', 'first');
  await h.idle();
  const [row] = await read(h);
  const [wait] = h.runner.store.limitWaits(['waiting']);
  assert.equal(row.outcome, 'waiting');
  assert.equal(row.reason, 'plan_wait');
  assert.equal(row.start_at, wait.start_at);
  assert.throws(() => h.runner.retryRun(row.run), /waiting/);
  assert.equal(h.turns.length, 1);
  await h.close({ keep: true });
  const next = await seatLab([], { dir: h.root });
  t.after(() => next.close());
  assert.deepEqual(await read(next), [row]);
  assert.throws(() => next.runner.retryRun(row.run), /waiting/);
  next.runner.limits.now = () => Date.parse(wait.start_at) + 1;
  await next.runner.limits.tick();
  await next.idle();
  assert.equal(next.turns.length, 1);
  assert.equal((await read(next))[0].outcome, 'completed');
  assert.equal((await read(next))[0].reply, next.runs().at(-1).reply_seq);
  assert.throws(() => next.runner.retryRun(row.run), /Already retried/);
});

test('a queue edit does not complete the originally requested revision', async (t) => {
  const h = await room(t);
  h.runner.pause();
  h.as('lead', 'first', 'Review original', { meta: { revision: 'original' } });
  const [{ id }] = h.runs();
  h.runner.updateQueuedTurn('first', id, { text: 'Review replacement' });
  h.runner.resume();
  await h.idle();
  assert.equal(h.runs()[0].status, 'done');
  for (const code of ['queue_edited', '']) {
    h.runner.store.updateRun(id, { block_code: code });
    const [row] = await read(h);
    assert.equal(row.outcome, 'edited');
    assert.equal(row.reason, 'queue_edited');
    assert.equal(row.requested_revision, 'original');
    assert.equal(row.reply, null);
  }
});

for (const restart of [false, true]) {
  for (const review of [false, true]) {
    test(`owner correction links the exact delivery once, restart=${restart}, relay=${review}`, async (t) => {
      let h = await seatLab(['lead', 'first']);
      t.after(() => h.close());
      h.hub.runtime.routing.setMode('shadow');
      if (restart) h.runner.pause();
      const { message } = await executeTool(
        h.hub.runtime,
        'hub_post',
        { channel: 'general', to: ['first'], body: 'Check evidence', intent: 'review', revision: 'original', wake: restart },
        'lead',
        null,
        { boundAgent: 'lead' },
      );
      const original = restart && h.runs('first')[0].id;
      if (restart) {
        await h.close({ keep: true });
        h = await seatLab([], { dir: h.root });
        h.runner.resume();
      }
      if (review) h.db.setChannelRelayMode('general', 'review');
      const routing = h.hub.runtime.routing;
      const row = routing.rows('general', message.seq)[0];
      const request = () => routing.ownerAction({ ...row, operation: 'request' }, h.runner);
      const result = request();
      assert.equal(result.ok, true);
      assert.ok(request().duplicate);
      let run = result.run_id;
      if (review) {
        const [pending] = await read(h);
        assert.equal(pending?.outcome, 'pending');
        assert.equal(pending.relay, result.relay_id);
        run = h.runner.approveRelay(result.relay_id).run_id;
      }
      await h.idle();
      assert.ok(run);
      const [record] = await read(h);
      assert.equal(record?.request, message.seq);
      assert.equal(record.run, original || run);
      assert.equal(record.outcome, 'completed');
      assert.equal(record.approval, 'not established');
      assert.equal(record.reply, h.runner.store.getRun(run).reply_seq);
      if (original) assert.throws(() => h.runner.retryRun(original), /later run/);
      assert.equal(h.turns.length, 1);
    });
  }
}
