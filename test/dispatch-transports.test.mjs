import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ClaudeSession } from '../src/runners/adapters/claude.mjs';
import { AcpSession } from '../src/runners/adapters/acp.mjs';
import { seatLab, until } from './helpers/seat-lab.mjs';

const result = (uuid, extra = {}) => ({
  type: 'result',
  session_id: 'room',
  subtype: 'success',
  uuid,
  is_error: false,
  result: 'done',
  ...extra,
});
const init = { type: 'system', subtype: 'init', session_id: 'room' };
function transport(claude, starts, opts = {}) {
  const s = new (claude ? ClaudeSession : AcpSession)({ config: {}, ...opts, command: { prefixArgs: [] } });
  s.spawnChild = (_, { onLine }) => {
    s.child = {};
    s.feed = (m) => onLine(JSON.stringify(m));
  };
  s.writeJson = ({ type, method, id }) => {
    if (type === 'user' || method === 'session/prompt') {
      starts.push({ s, id, live: true });
      if (claude) s.feed(init);
    } else if (method && id !== undefined)
      s.feed({ jsonrpc: '2.0', id, result: method === 'session/new' ? { sessionId: 'room' } : {} });
  };
  s.stop = async () => !starts.some((x) => x.live);
  return s;
}

for (const claude of [true, false])
  test(`${claude ? 'Claude' : 'ACP'}: ambiguous frames leave the exact prompt live, including across reuse`, async (t) => {
    const starts = [];
    const h = await seatLab([['worker', claude ? 'claude' : 'omp', claude ? {} : { baseUrl: 'http://127.0.0.1:1/v1' }]], {
      options: { runnerSessionFactory: (_, o) => transport(claude, starts, o) },
    });
    t.after(() => h.close());
    h.say('worker', 'one');
    for (let i = 0; i < 3; i++) {
      await until(() => starts[i]);
      const x = starts[i],
        { s, id } = x,
        run = h.runs('worker')[i].id;
      assert.equal(s, starts[0].s);
      if (i < 2) h.say('worker', `follow-up ${i}`);
      const rpc = { id, jsonrpc: '2.0', result: { stopReason: 'end_turn' } };
      const bad = claude
        ? [
            result('child', { parent_tool_use_id: 'nested' }),
            { ...init, session_id: 'foreign' },
            result('foreign', { session_id: 'foreign' }),
            { type: 'result' },
            { type: 'result', session_id: 'room' },
            result('absent', { session_id: undefined }),
            result('   '),
            result('invalid', { subtype: 'pending' }),
            result('nottext', { result: [] }),
            result('wrong', { is_error: 'false' }),
            ...(i ? [result('ok0'), result('idle')] : []),
          ]
        : [
            { ...rpc, id: id - 1 },
            { ...rpc, jsonrpc: '1.0' },
            { ...rpc, error: { code: -32602, message: 'both' } },
            { id, error: {} },
            { id, result: null },
            { id, result: {} },
            { id, result: { stopReason: 'other' } },
            { id, result: { stopReason: ['end_turn'] } },
            { ...rpc, result: { stopReason: 'end_turn', sessionId: 'other' } },
          ];
      for (const frame of bad) s.feed(frame);
      await sleep(65);
      assert.equal(starts.length, i + 1);
      assert.equal(h.runner.store.getRun(run).status, 'running');
      assert.equal(h.db.db.prepare('SELECT count(*) n FROM runner_open_turns WHERE run=?').get(run).n, 1);
      assert.equal(s.sessionId, 'room');
      x.live = false;
      s.feed(claude ? result(`ok${i}`) : rpc);
      if (claude) s.feed(result('idle'));
    }
    await h.idle();
    assert.deepEqual(
      h.runs('worker').map((r) => r.status),
      ['done', 'done', 'done'],
    );
    assert.equal(starts.length, 3);
  });

test('ACP: cancellation, refusal, limits and RPC rejection terminate without success; only the prompt reply counts', async () => {
  const starts = [],
    ends = [],
    s = transport(false, starts);
  s.on('turn_end', (e) => ends.push(e));
  for (const reason of ['cancelled', 'refusal', 'max_tokens', 'max_turn_requests', 'rejected', 'end_turn']) {
    const n = starts.length,
      pending = s.sendTurn('check');
    await until(() => starts[n]);
    if (!n) s.interrupt();
    const { id } = starts[n];
    assert.equal(ends.length, n);
    const frame = {
      jsonrpc: '2.0',
      id,
      ...(reason === 'rejected' ? { error: { code: -32602, message: 'invalid params' } } : { result: { stopReason: reason } }),
    };
    s.feed(frame);
    s.feed(frame);
    await pending;
    assert.equal(ends.length, n + 1);
    assert.equal(ends[n].ok, reason === 'end_turn', reason);
  }
});

test('Claude: interrupt control is not termination, a real error or refusal is not success', () => {
  const s = transport(true, []),
    ends = [];
  s.on('turn_end', (e) => ends.push(e));
  s.sendTurn('check');
  s.interrupt();
  s.feed({ type: 'control_response', response: { subtype: 'success' } });
  assert.equal(ends.length, 0);
  s.feed(result('a', { is_error: true, subtype: 'error_during_execution', result: undefined, errors: ['interrupted'] }));
  s.sendTurn('check');
  s.feed(result('b', { stop_reason: 'refusal' }));
  assert.deepEqual(
    ends.map((e) => e.ok),
    [false, false],
  );
});

test('Claude: a tool step is not a completed turn, but explicit tool-step limit failures are final', () => {
  const s = transport(true, []),
    ends = [];
  s.on('turn_end', (e) => ends.push(e));
  s.sendTurn('check');
  const cap = result('cap', {
    is_error: true,
    subtype: 'error_max_budget_usd',
    stop_reason: 'tool_use',
    result: undefined,
    errors: ['Budget exceeded'],
  });
  for (const frame of [
    result('partial', { stop_reason: 'tool_use' }),
    { ...cap, session_id: 'foreign' },
    { ...cap, subtype: 'unknown' },
    { ...cap, errors: undefined },
    { ...cap, is_error: false },
    { ...cap, stop_reason: 'unknown' },
  ]) {
    s.feed(frame);
    assert.equal(s.busy, true);
    assert.equal(ends.length, 0);
  }
  s.feed(cap);
  assert.equal(s.busy, false);
  assert.equal(ends[0].ok, false);
  assert.match(ends[0].error, /Budget exceeded/);
  s.sendTurn('try again');
  s.feed(cap);
  assert.equal(s.busy, true);
  s.feed({ ...cap, uuid: 'turns', subtype: 'error_max_turns', errors: ['Reached turn limit'] });
  assert.equal(s.busy, false);
  assert.match(ends[1].error, /Reached turn limit/);
  s.sendTurn('one more');
  s.feed(result('done'));
  assert.deepEqual(ends.map((e) => e.ok), [false, false, true]);
});

test('legacy Claude: no result from usage alone, resume anonymous output on a fresh transport', async (t) => {
  const starts = [];
  const h = await seatLab([['worker', 'claude']], { options: { runnerSessionFactory: (_, o) => transport(true, starts, o) } });
  t.after(() => h.close());
  h.say('worker', 'one');
  h.say('worker', 'two');
  for (const i of [0, 1]) {
    const x = await until(() => starts[i]);
    const legacy = { type: 'result', session_id: 'room', is_error: false, result: 'ok' };
    if (i) {
      assert.notEqual(x.s, starts[0].s);
      starts[0].s.feed(legacy);
    }
    x.s.feed({ type: 'assistant', message: { id: `m${i}`, content: [] } });
    x.s.feed({ type: 'result', session_id: 'room', usage: { input_tokens: 50 } });
    assert.equal(x.s.busy, true);
    x.live = false;
    x.s.feed(legacy);
  }
  await h.idle();
  assert.deepEqual(
    h.runs('worker').map((r) => r.status),
    ['done', 'done'],
  );
});

test('Claude counts separate assistant blocks once each, even on one message', () => {
  const s = transport(true, []), draft = [];
  s.on('text', e => draft.push(e.delta));
  s.sendTurn('check');
  for (const [uuid, text] of [['first', 'x'], ['second', 'y'], ['first', 'x']])
    s.feed({ type: 'assistant', uuid, message: { id: 'one', content: [{ type: 'text', text }] } });
  assert.deepEqual(draft, ['x', 'y']);
});

test('Claude resumes the current stream after ignoring an earlier message', () => {
  const s = transport(true, [], { acceptEvent: (_, kind, id) => kind !== 'message' || id !== 'old' });
  const draft = [];
  s.on('text', e => draft.push(e.delta));
  s.sendTurn('check');
  const stream = event => s.feed({ type: 'stream_event', event });
  const text = text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  stream({ type: 'message_start', message: { id: 'new' } });
  text('cur');
  stream({ type: 'message_start', message: { id: 'old' } });
  text('previous');
  stream({ type: 'message_stop' });
  text('rent');
  stream({ type: 'message_stop' });
  assert.equal(draft.join(''), 'current');
});

test('Claude does not settle anonymous success on a start frame alone', () => {
  const s = transport(true, [], { resumeSessionId: 'room' }), ends = [];
  s.on('turn_end', e => ends.push(e.resultText));
  s.sendTurn('check');
  s.feed({ type: 'stream_event', event: { type: 'message_start', message: { id: 'new' } } });
  s.feed(result(undefined, { result: 'previous' }));
  assert.ok(s.busy);
  s.feed({ type: 'stream_event', event: { type: 'message_stop' } });
  s.feed(result(undefined, { result: 'current' }));
  assert.deepEqual(ends, ['current']);
});

test('legacy Claude streams without a final block require matching text or complete anonymous counts', () => {
  const counts = { input_tokens: 15, cache_read_input_tokens: 2, cache_creation_input_tokens: 0, output_tokens: 3 };
  for (const text of [true, false]) {
    const s = transport(true, []), ends = [];
    s.on('turn_end', e => ends.push(e.resultText));
    s.sendTurn('check');
    const stream = event => s.feed({ type: 'stream_event', event });
    stream({ type: 'message_start', message: text ? { id: 'current' } : { usage: counts } });
    if (text) stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fresh' } });
    else s.feed({ type: 'system', subtype: 'compact_boundary' });
    const legacy = { type: 'result', session_id: 'room', result: 'fresh' };
    s.feed({ ...legacy, result: 'stale', is_error: false });
    s.feed({ ...legacy, result: 'stale', usage: { ...counts, output_tokens: 4 } });
    s.feed({ ...legacy, result: 'stale', usage: { input_tokens: 15, output_tokens: 3 } });
    assert.ok(s.busy);
    s.feed(text ? { ...legacy, is_error: false } : { ...legacy, usage: counts });
    assert.deepEqual(ends, ['fresh']);
    assert.ok(s.retireTransport);
  }
});

test('a tool response cannot settle the next block and exact streamed success still works', () => {
  const s = transport(true, []), ends = [];
  s.on('turn_end', e => ends.push(e.resultText));
  s.sendTurn('check');
  s.feed({ type: 'assistant', message: { id: 'tools', content: [{ type: 'tool_use', name: 'Read', id: 't' }] } });
  s.feed({ type: 'stream_event', event: { type: 'message_start', message: { id: 'new' } } });
  s.feed({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fresh' } } });
  s.feed(result(undefined, { result: 'stale' }));
  assert.ok(s.busy);
  s.feed(result(undefined, { result: 'fresh' }));
  assert.deepEqual(ends, ['fresh']);
});

test('resumed Claude rejects a replayed envelope and a reused result supported by counts alone', () => {
  const seen = new Set();
  const open = () => {
    const s = transport(true, [], { resumeSessionId: 'room', acceptEvent: (session, kind, id) => {
      const key = JSON.stringify([session, kind, id]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    } });
    s.sendTurn('check');
    return s;
  };
  const usage = { input_tokens: 15, cache_read_input_tokens: 2, cache_creation_input_tokens: 0, output_tokens: 3 };
  const message = { type: 'assistant', uuid: 'envelope', message: { content: [{ type: 'text', text: 'old' }] } };
  const end = { type: 'result', session_id: 'room', result: 'old', usage };
  const first = open();
  first.feed(message);
  first.feed(end);
  assert.ok(!first.busy);
  const second = open();
  second.feed(message);
  assert.equal(second.turnText, '');
  second.feed({ type: 'stream_event', event: { type: 'message_start', message: { usage } } });
  second.feed(end);
  assert.ok(second.busy);
  second.feed({ ...end, result: 'fresh' });
  assert.ok(!second.busy);
});

test('an anonymous stream and its immediate assistant summary use one uncertain observation', () => {
  const usage = { input_tokens: 15, cache_read_input_tokens: 2, cache_creation_input_tokens: 0, output_tokens: 3 };
  const s = transport(true, []), samples = [];
  s.on('response_usage', e => samples.push(e));
  s.sendTurn('check');
  s.feed({ type: 'stream_event', event: { type: 'message_start', message: { usage: { ...usage, output_tokens: 0 } } } });
  s.feed({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fresh' } } });
  s.feed({ type: 'stream_event', event: { type: 'message_stop' } });
  s.feed({ type: 'assistant', message: { usage, content: [{ type: 'text', text: 'fresh' }] } });
  s.feed({ type: 'assistant', message: { usage, content: [] } });
  assert.equal(s.turnText, 'fresh');
  assert.equal(samples.length, 3);
  assert.ok(samples.every(e => e.anonymous));
  assert.equal(samples[0].id, samples[1].id);
  assert.notEqual(samples[1].id, samples[2].id);
});

test('stream summaries respect text and model, and only repeated event IDs lose their delta', () => {
  const usage = { input_tokens: 10, output_tokens: 2 };
  for (const [id, model, text, same] of [
    [undefined, 'opus', 'haha', false],
    [undefined, 'sonnet', 'other', false],
    ['identified', 'sonnet', 'haha', true],
  ]) {
    const s = transport(true, []), ids = [];
    s.on('response_usage', e => ids.push(e.id));
    s.sendTurn('check');
    const stream = (event, uuid) => s.feed({ type: 'stream_event', event, uuid });
    stream({ type: 'message_start', message: { id, model: 'sonnet', usage } });
    for (const uuid of ['a', 'b', 'a']) stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ha' } }, uuid);
    stream({ type: 'message_stop' });
    s.feed({ type: 'assistant', uuid: 'final', message: { model, usage, content: [{ type: 'text', text }] } });
    assert.equal(s.turnText, same ? 'haha' : 'haha' + text);
    assert.equal(new Set(ids).size, same ? 1 : 2);
  }
});
