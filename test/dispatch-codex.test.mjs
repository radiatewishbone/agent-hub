import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexAppServerSession } from '../src/runners/adapters/codex-app-server.mjs';
import { seatLab, until } from './helpers/seat-lab.mjs';

// Only the transport is synthetic. Include the pending RPC map and the JSON parser.
function transport(start, opts = { config: { model: 'test' } }) {
  const s = new CodexAppServerSession({ ...opts, command: { prefixArgs: [] } });
  s.spawnChild = (_, { onLine, onExit }) => {
    s.child = {};
    s.feed = (msg) => onLine(JSON.stringify(msg));
    s.exit = () => onExit(1);
  };
  s.complete = (params) => s.feed({ method: 'turn/completed', params });
  s.writeJson = ({ id, method }) => {
    if (id === undefined) return;
    if (method === 'turn/start') return start(s, id);
    s.feed({ id, result: method === 'thread/start' ? { thread: { id: 'thread' } } : {} });
  };
  s.ends = [];
  s.on('turn_end', (e) => s.ends.push(e));
  return s;
}
const turn = (id, status = 'completed') => ({ turn: { id, status } });

for (const ambiguous of [false, true])
  test(`Codex reservation until ${ambiguous ? 'exit after invalid start' : 'correlated terminal event'}`, async (t) => {
    const sessions = {},
      starts = [],
      live = new Set();
    let peak = 0;
    function factory(_, opts) {
      const agent = opts.config.id;
      const s = transport((session, id) => {
        starts.push(agent);
        live.add(agent);
        peak = Math.max(peak, live.size);
        session.feed({ id, result: ambiguous && agent === 'a' ? { turn: { status: 'completed' } } : turn(agent, 'inProgress') });
      }, opts);
      s.stop = async () => !live.has(agent);
      return (sessions[agent] = s);
    }
    const h = await seatLab(['a', 'b'], { options: { runnerSessionFactory: factory } });
    t.after(async () => {
      live.clear();
      await h.close();
    });
    h.say('a');
    await until(() => live.has('a'));
    h.say('b');
    await until(() => h.runner.agents.get('b').queue.length);
    for (const p of [{}, { turn: { status: 'completed' } }, turn('a', 'inProgress')]) sessions.a.complete(p);
    await sleep(80);
    assert.deepEqual(starts, ['a']);
    assert.equal(h.runs('a')[0].status, 'running');
    assert.equal(h.db.db.prepare("SELECT count(*) n FROM runner_open_turns WHERE agent='a'").get().n, 1);
    if (ambiguous) assert.ok(h.runner.agents.get('a').current.stopUnknown);
    live.delete('a');
    if (ambiguous) sessions.a.exit();
    else sessions.a.complete(turn('a'));
    await until(() => live.has('b'));
    live.delete('b');
    sessions.b.complete(turn('b'));
    await h.idle();
    assert.equal(peak, 1);
    assert.deepEqual(starts, ['a', 'b']);
  });

test('Codex early telemetry, late duplicates and invalid completions cannot settle a reused session', async () => {
  let n = 0;
  const s = transport((session, id) => {
    session.complete({});
    session.feed({ method: 'item/agentMessage/delta', params: { delta: 'text' } });
    session.feed({ id, result: turn(String(++n), 'inProgress') });
    if (n === 1) session.complete(turn('1'));
  });
  await s.sendTurn('first');
  assert.equal(s.ends[0].resultText, 'text');
  await s.sendTurn('next');
  for (const p of [
    turn('1'),
    turn('2', 'pending'),
    turn('2', null),
    { turn: { id: '2' } },
    { turnId: '2' },
    { ...turn('2'), threadId: '' },
    { ...turn('2'), turnId: null },
    { ...turn('2'), thread: { id: 'other' } },
    { ...turn('2'), turnId: '1' },
    { ...turn('2'), status: 'inProgress' },
    { ...turn('2'), turn: { ...turn('2').turn, threadId: 'other' } },
  ]) {
    s.complete(p);
    assert.equal(s.ends.length, 1, JSON.stringify(p));
  }
  s.complete({ threadId: 'thread', turnId: '2', turn: { id: '2' } }); // scoped legacy form
  s.complete(turn('2'));
  assert.deepEqual(
    s.ends.map((e) => e.ok),
    [true, true],
  );
  await s.sendTurn('interrupt');
  s.complete(turn('3', 'interrupted'));
  assert.equal(s.ends[2].confirmedInterrupt, true);
});

test('Codex malformed start evidence cannot grant release or borrow an early identity', async () => {
  for (const response of [
    { result: {} },
    { result: turn(' ') },
    { result: turn(1) },
    { result: { ...turn('x'), threadId: 'wrong' } },
    { error: {} },
    { result: turn('x'), error: { code: -1, message: 'conflicting' } },
  ]) {
    const s = transport((session, id) => {
      session.feed({ method: 'turn/started', params: turn('x', 'inProgress') });
      session.complete(turn('x'));
      session.feed({ id, ...response });
    });
    await assert.rejects(s.sendTurn('go'));
    s.complete(turn('x'));
    assert.equal(s.ends.length, 0);
    assert.ok(s.busy);
    s.exit();
    assert.equal(s.ends.length, 1);
    assert.equal(s.ends[0].ok, false);
  }
});

test('Codex start response distinguishes rejection, terminal success/failure, unknown state and repeated IDs', async () => {
  const replies = [
    { error: { code: -32000, message: 'refused' } },
    ...[turn('1'), turn('2', 'failed'), turn('3', 'unknown'), turn('1')].map((result) => ({ result })),
  ];
  const s = transport((session, id) => session.feed({ id, ...replies.shift() }));
  for (let i = 0; i < 4; i++) await s.sendTurn('go');
  assert.deepEqual(
    s.ends.map((e) => e.ok),
    [false, true, false],
  );
  s.complete(turn('3'));
  assert.equal(s.ends.length, 4);
  await assert.rejects(s.sendTurn('duplicate'));
  s.complete(turn('1'));
  assert.equal(s.ends.length, 4);
  s.exit();
});
