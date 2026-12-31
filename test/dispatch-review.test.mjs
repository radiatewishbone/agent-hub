import test from 'node:test';
import assert from 'node:assert/strict';
import { seatLab } from './helpers/seat-lab.mjs';
import { executeTool } from '../src/mcp-core.mjs';

for (const mode of ['role', 'prior', 'structured', 'alias', 'follow-up', 'blocked', 'multiple'])
  test(`closing review: ${mode}`, async (t) => {
    const h = await seatLab(['lead', ['first', 'codex', { role: 'reviewer' }], 'second', 'third'], {
      brain: async ({ id }) => {
        if (id !== 'lead') return { text: 'ok' };
        const to = mode === 'prior' ? 'reviewer' : mode === 'role' ? 'second' : 'first';
        h.as('lead', to, 'Please inspect the edits.', {
          meta: mode === 'structured' ? { intent: 'review' } : mode === 'blocked' ? { hop: h.runner.maxHops } : {},
        });
        if (mode === 'multiple') h.as('lead', 'third', 'Review this');
        return {
          text:
            mode === 'role'
              ? 'Done. @reviewer please review'
              : mode === 'follow-up'
                ? 'Done. @first please review the new migration separately'
                : `Done. @${mode === 'alias' ? 'inspector' : 'first'} @second please review`,
        };
      },
    });
    t.after(() => h.close());
    if (mode === 'alias') h.db.aliases = { ...h.db.aliases, inspector: 'first' };
    h.say('lead');
    await h.idle();
    const expected = ['lead', 'first', mode === 'follow-up' ? 'first' : 'second'];
    if (mode === 'multiple') expected.push('third');
    assert.deepEqual(h.turns.map((x) => x.id).sort(), expected.sort());
  });

for (const action of ['approve', 'drop', 'edit', 'failure'])
  test(`relay outcome: ${action}`, async (t) => {
    const h = await seatLab(['lead', 'first'], {
      brain: async () => ({ ok: action !== 'failure', text: 'checked', error: action === 'failure' ? 'failed' : null }),
    });
    t.after(() => h.close());
    h.db.setChannelRelayMode('general', 'review');
    const { message } = h.as('lead', 'first', 'Review', { meta: { revision: 'one' } });
    const [relay] = h.db.listPendingRelays({ channel: 'general', status: 'pending' });
    const read = async () =>
      (
        await executeTool(
          h.hub.runtime,
          'hub_overview',
          { agent: 'lead', execution_channel: 'general', execution_seq: message.seq },
          'lead',
          null,
          { boundAgent: 'lead' },
        )
      ).execution.requests[0];
    assert.equal((await read()).outcome, 'pending');
    if (action === 'drop') h.runner.dropRelay(relay.id);
    else {
      h.runner.approveRelay(relay.id, { edited_body: action === 'edit' ? 'Different revision' : '' });
      await h.idle();
    }
    const row = await read();
    assert.equal(row.approval, 'not established');
    assert.equal(row.outcome, { drop: 'dropped', edit: 'edited', approve: 'completed', failure: 'failed' }[action]);
    assert.equal(row.run, ['drop', 'edit'].includes(action) ? null : h.runs('first')[0].id);
    assert.deepEqual(
      h.runner.execution().requests.find((r) => r.request === message.seq),
      row,
    );
    if (action === 'approve') {
      h.runner.resumeHopCeiling({ seq: message.seq, agent: 'first' });
      await h.idle();
      assert.equal((await read()).run, row.run);
      h.db.db.prepare('DELETE FROM runner_runs WHERE id=?').run(row.run);
      assert.equal((await read()).outcome, 'unknown');
    }
    h.db.deleteMessage(message.seq);
    assert.equal(await read(), undefined);
  });

for (const change of ['edit', 'delete', 'replace'])
  test(`stale relay: ${change}`, async (t) => {
    const h = await seatLab(['lead', 'first']);
    t.after(() => h.close());
    h.db.setChannelRelayMode('general', 'review');
    const { message } = h.as('lead', 'first', 'Review');
    const [relay] = h.db.listPendingRelays({ channel: 'general' });
    if (change === 'edit') h.db.editMessage(message.seq, { body: 'different' });
    if (change === 'delete') h.db.deleteMessage(message.seq);
    if (change === 'replace') {
      h.runner.deleteAgent('first');
      h.runner.createAgent({ id: 'first', provider: 'codex', reclaim: true });
    }
    assert.throws(() => h.runner.approveRelay(relay.id), /changed/);
    assert.deepEqual(h.runner.execution().requests, []);
    assert.equal(h.turns.length, 0);
  });

for (const mode of ['repeat', 'all', 'replacement', 'unrelated'])
  test(`resolved role: ${mode}`, async (t) => {
    const h = await seatLab(['lead', ['first', 'codex', { role: 'reviewer' }], ['second', 'codex', { role: 'reviewer' }]], {
      brain: async ({ id }) => {
        if (id !== 'lead') return { text: 'ok' };
        h.as('lead', 'reviewer', mode === 'unrelated' ? 'Publish a summary' : 'Review this');
        if (mode === 'replacement') {
          h.runner.deleteAgent('first');
          h.runner.createAgent({ id: 'first', provider: 'codex', role: 'reviewer', reclaim: true });
        }
        return { text: `Done. @${mode === 'all' ? 'reviewer*' : mode === 'repeat' ? 'reviewer' : 'first'} please review` };
      },
    });
    t.after(() => h.close());
    h.say('lead');
    await h.idle();
    const expected = ['lead', 'first'];
    if (mode === 'all') expected.push('second');
    if (mode === 'unrelated') expected.push('first');
    assert.deepEqual(h.turns.map((x) => x.id).sort(), expected.sort());
  });

test('relay revisions stay independent across restart; edited evidence cannot attest a reply', async (t) => {
  const h = await seatLab(['lead', 'first']);
  h.db.setChannelRelayMode('general', 'review');
  const requests = ['old', 'new'].map(
    (revision) => h.as('lead', 'first', 'Review', { meta: { intent: 'review', revision } }).message,
  );
  const [old, next] = h.db.listPendingRelays({ channel: 'general' });
  h.runner.dropRelay(old.id);
  const { run_id } = h.runner.approveRelay(next.id);
  await h.idle();
  await h.close({ keep: true });
  const again = await seatLab([], { dir: h.root });
  t.after(() => again.close());
  const rows = () => again.runner.execution().requests.filter((r) => r.requester === 'lead');
  assert.deepEqual(
    rows().map((r) => [r.request, r.requested_revision, r.outcome, r.run]),
    [
      [requests[1].seq, 'new', 'completed', run_id],
      [requests[0].seq, 'old', 'dropped', null],
    ],
  );
  again.db.editMessage(rows()[0].reply, { body: 'PASS' });
  assert.deepEqual(
    rows().map((r) => r.outcome),
    ['dropped'],
  );
  assert.equal(again.turns.length, 0);
});

for (const [before, after, count] of [
  ['`@alpha`', '`@beta`', 2],
  ['`@alpha`', '`@alpha`', 1],
  ['`a b`', '`a  b`', 2],
  ['```js\n@alpha\n```', '```js\n@beta\n```', 2],
  ['```\n@first\n```', '```\n@first\n```', 1],
  ['https://example.invalid/?q=@old', 'https://example.invalid/?q=@new', 2],
  ['rev 19', 'rev 20', 2],
])
  test(`closing review keeps literal ${JSON.stringify(after)} (${count})`, async (t) => {
    const h = await seatLab(['lead', ['first', 'codex', { role: 'reviewer' }], 'second'], {
      brain: async ({ id }) => {
        if (id !== 'lead') return { text: 'ok' };
        h.as('lead', 'reviewer', `Please review ${before}`);
        return { text: `Done. @alias @second Please review ${after}` };
      },
    });
    t.after(() => h.close());
    h.db.aliases = { ...h.db.aliases, alias: 'first' };
    h.say('lead');
    await h.idle();
    assert.equal(h.runs('first').length, count);
    assert.equal(h.runs('second').length, 1);
    assert.ok(h.runner.execution().requests.every((r) => r.approval === 'not established'));
  });

for (const mode of ['edit', 'sealed', 'reply-sealed', 'sender-replaced', 'withdrawn', 'relay-dropped', 'relay-edited'])
  test(`closing evidence: ${mode}`, async (t) => {
    const h = await seatLab(['lead', 'first'], {
      brain: async ({ id }) => {
        if (id !== 'lead') return { text: 'PASS' };
        const { message } = h.as('lead', 'first', 'Review `v1`');
        if (mode === 'edit') h.db.editMessage(message.seq, { body: 'Review `v1` (edited)' });
        if (mode === 'sealed') seal(message.seq);
        if (mode.startsWith('relay-')) {
          const [r] = h.db.listPendingRelays({ channel: 'general' });
          if (mode === 'relay-dropped') h.runner.dropRelay(r.id);
          else h.runner.approveRelay(r.id, { edited_body: 'Review `v2`' });
        }
        return { text: 'Done. @first Review `v1`' };
      },
    });
    const seal = (seq) =>
      h.db.db.prepare(`UPDATE messages SET meta_json=json_set(meta_json,'$.blind_round_id','sealed') WHERE seq=?`).run(seq);
    t.after(() => h.close());
    if (mode.startsWith('relay-')) h.db.setChannelRelayMode('general', 'review');
    h.say('lead');
    await h.idle();
    const rows = () => h.runner.execution().requests.filter((x) => x.requester === 'lead');
    assert.equal(h.runs('lead')[0].status, 'done');
    assert.equal(h.runs('first').length, ['edit', 'sealed'].includes(mode) ? 2 : mode === 'relay-dropped' ? 0 : 1);
    if (mode.startsWith('relay-')) {
      assert.equal(h.db.listPendingRelays({ channel: 'general', status: 'pending' }).length, 0);
      assert.equal(rows()[0].outcome, mode === 'relay-dropped' ? 'dropped' : 'edited');
      assert.equal(rows()[0].run, null);
    }
    assert.ok(rows().length && rows().every((x) => x.approval === 'not established'));
    if (mode === 'reply-sealed') seal(rows()[0].reply);
    if (mode === 'sender-replaced') {
      h.runner.deleteAgent('lead');
      h.runner.createAgent({ id: 'lead', provider: 'codex', reclaim: true });
    }
    if (mode === 'withdrawn') h.db.setChannelMember('general', 'lead', 'kick');
    if (['withdrawn', 'sender-replaced', 'reply-sealed'].includes(mode)) assert.deepEqual(rows(), []);
  });

for (const [kind, body, correction] of [
  ['chat', 'PASS', 'REOPEN. The revised totals double-count late crates.'],
  ['decision', 'Ship the August export.', 'Hold distribution until the apple totals agree.'],
]) test(`owner can review a queued ${kind} correction without dispatching it`, async (t) => {
  const h = await seatLab(['lead', 'first']);
  t.after(() => h.close());
  const call = (agent, tool, args) => executeTool(h.hub.runtime, tool, { channel: 'general', ...args }, agent, null, { boundAgent: agent });
  h.runner.pause();
  const revision = 'a'.repeat(40);
  const parent = await call('lead', 'hub_post', { to: ['first'], body: 'Review this commit', revision, intent: 'action' });
  const { message } = await call('first', 'hub_post', {
    to: ['lead'], body, kind, reply_to: parent.message.seq, revision, intent: 'review', terminal: kind === 'chat', delivery_mode: 'queue',
  });
  const seq = message.seq;
  const edit = await call('first', 'hub_edit', { seq, body: correction });
  assert.match(edit.warnings?.[0] || '', /do not notify.*hub_post/);
  const receipt = () => h.runner.execution().requests.find(r => r.request === seq);
  assert.equal(receipt(), undefined);
  h.runner.resume();
  await h.idle();
  const [run] = h.runs('lead');
  assert.equal(run.block_code, 'source_changed');
  assert.equal(receipt()?.outcome, 'edit_not_sent');
  assert.equal(receipt().run, run.id);
  assert.equal(receipt().approval, 'not established');
  assert.ok(!JSON.stringify(receipt()).includes(correction));
  assert.deepEqual((await call('first', 'hub_overview', { execution_channel: 'general', execution_seq: seq })).execution.requests, []);
  assert.throws(() => h.runner.retryRun(run.id), /changed/);
  assert.deepEqual(h.turns.map(x => x.id), ['first']);
  await call('first', 'hub_post', {
    to: ['lead'], body: correction, kind, reply_to: parent.message.seq, revision, intent: 'finding', delivery_mode: 'queue',
  });
  await h.idle();
  assert.deepEqual(h.turns.map(x => x.id), ['first', 'lead']);
  assert.ok(h.turns.at(-1).text.includes(correction));
  h.db.setChannelMember('general', 'lead', 'kick');
  assert.equal(receipt(), undefined);
});

test('no correction receipt for competing edits or unavailable evidence', async (t) => {
  const h = await seatLab(['lead', 'first']);
  t.after(() => h.close());
  h.runner.pause();
  const root = h.say('first', 'Review', { wake: false }).message;
  const send = (reply_to) => h.as('first', 'lead', 'PASS', { reply_to }).message.seq;
  const draft = send();
  h.runner.updateQueuedTurn('lead', h.runs('lead')[0].id, { text: 'draft' });
  const cancelled = send();
  h.runner.removeQueuedTurn('lead', h.runs('lead').at(-1).id);
  const thread = send(root.seq);
  const late = send(root.seq);
  const legacy = send();
  const hidden = send();
  const deleted = send();
  const delivered = send();
  for (const seq of [cancelled, draft, thread, legacy, hidden, deleted, root.seq]) h.db.editMessage(seq, { body: 'Reopen' });
  h.runner.resume();
  await h.idle();
  for (const seq of [late, delivered]) h.db.editMessage(seq, { body: 'Later change' });
  const notices = () => h.runner.execution().requests.filter(x => x.outcome === 'edit_not_sent').map(x => x.request);
  assert.deepEqual(notices(), [deleted, hidden, legacy]);
  h.db.db.prepare("UPDATE runner_runs SET source_json=json_remove(source_json,'$[0].editStamp') WHERE trigger_seq=?").run(legacy);
  h.db.deleteMessage(deleted);
  h.db.db.prepare("UPDATE messages SET meta_json=json_set(meta_json,'$.blind_sealed',1) WHERE seq=?").run(hidden);
  assert.deepEqual(notices(), []);
});
