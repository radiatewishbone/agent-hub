import test from 'node:test';
import assert from 'node:assert/strict';
import { HubDB } from '../src/db.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runnerRoom, until } from './helpers/runner-room.mjs';
import { CostCounter, normalizeUsage } from '../src/runners/telemetry.mjs';
import { RunnerStore } from '../src/runners/store.mjs';
import { pinRuntime } from '../src/provenance.mjs';
import { ClaudeSession } from '../src/runners/adapters/claude.mjs';
import { OpenAICompatSession } from '../src/runners/adapters/openai-compat.mjs';
import { executeTool } from '../src/mcp-core.mjs';

async function setup(t, snapshot) {
  const r = await runnerRoom(snapshot ? 0 : 6, true, null, { snapshot });
  t.after(r.close);
  const login = await fetch(r.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: r.token }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const get = async (p) => {
    const res = await fetch(r.url + p, { headers });
    assert.equal(res.status, 200);
    return res.headers.get('content-type').includes('json') ? res.json() : res.text();
  };
  const turn = async (id, text) => {
    const { message } = r.send(id, text);
    return until(() => r.runner.store.history({ trigger: message.seq }).find((row) => row.ended_at));
  };
  return { ...r, get, turn };
}

test('unpriced turns keep null in live events and replies while a reported zero stays priced', async (t) => {
  const { runner, turn, hub } = await setup(t);
  runner.updateAgent('captain', { model: 'unlisted-xyz' });
  const unknown = await turn('captain', 'hello');
  const live = runner.store.getRunEvents(unknown.id).find((e) => e.type === 'usage_live');
  assert.deepEqual([live.costUsd, live.costSource], [null, 'unknown']);
  const zero = await turn('reviewer', 'COST_SAMPLE 0');
  for (const [row, source, price] of [[unknown, 'unknown', null], [zero, 'provider', 0]]) {
    const meta = hub.db.getMessage(row.reply_seq).meta;
    assert.deepEqual([meta.cost_usd, meta.usage_live.costUsd, meta.usage_live.costSource], [price, price, source]);
    assert.equal(runner.store.getRun(row.id).cost_source, source);
    assert.equal(row.cost_usd, 0);
    assert.equal(hub.db.getAgentTotalSpend(row.agent_id).turns, 1);
    assert.equal(hub.db.getAgentTotalSpend(row.agent_id).cost_usd, 0);
  }
});

test('real JSON-RPC last vs total, duplicate update, bounded timeline and owner export', async (t) => {
  const { turn, get, url, runner } = await setup(t);
  const row = await turn('captain', 'METER_SAMPLE');
  const a = row.accounting;
  assert.deepEqual(
    [row.input_tokens, row.output_tokens, a.calls, a.reasoning, a.cached, a.uncached, a.current.used],
    [600, 60, 3, 6, 120, 480, 300],
  );
  assert.equal(a.tools, 500);
  assert.equal(a.cost.usd, (480 * 1.25 + 120 * 0.125 + 60 * 10) / 1e6);
  assert.equal(a.families.exec_command.calls, 500);
  assert.equal(runner.store.getRunTimeline(row.id).length, 60);
  const endpoint = '/api/runner/performance';
  assert.notEqual((await fetch(url + endpoint)).status, 200);
  const { totals, runtime } = await get(endpoint + '?verify=1');
  assert.equal(totals[0].input, 600);
  assert.equal(runtime.accounting, 2);
  let before = Number.MAX_SAFE_INTEGER,
    tools = 0;
  for (;;) {
    const { events } = await get(`${endpoint}?run=${row.id}&before=${before}`);
    if (!events.length) break;
    assert.ok(events[0].id < before && events.length <= 100);
    before = events.at(-1).id;
    tools += events.filter((e) => e.kind === 'tool').length;
    assert.doesNotMatch(JSON.stringify(events), /echo test/);
  }
  assert.equal(tools, 500);
  const archive = await get('/api/transcript?channel=general&tools=1&usage=1&format=json');
  const m = archive.messages.find((v) => v.seq === row.reply_seq);
  assert.equal(m.usage.input_tokens, 600);
  assert.equal(m.tool_coverage.count, 500);
  assert.equal(m.tool_coverage.truncated, true);
  assert.equal(m.tools.length, 60);
  assert.equal(archive.implementation.build, runtime.build);
  assert.ok(!JSON.stringify(archive).includes(row.session_id));
});

test('Claude repeated assistant and stream deltas count once; cumulative provider budget', async (t) => {
  const { turn, runner } = await setup(t);
  const deltas = [];
  for (const cost of [1, 1.5, 2.25]) {
    const row = await turn('reviewer', `COST_SAMPLE ${cost}`);
    const a = row.accounting;
    assert.deepEqual([a.calls, a.input, a.uncached, a.cached, a.created, a.output], [1, 20, 10, 8, 2, 3]);
    assert.equal(a.cost.source, 'provider');
    deltas.push(row.cost_usd);
  }
  assert.deepEqual(deltas, [1, 0.5, 0.75]);
  assert.equal(runner.store.totals()[0].reported, 2.25);
});

test('resumed, missing, reset, duplicate and free observations', () => {
  const counter = new CostCounter(false);
  assert.equal(counter.observe(7, 'a').delta, null);
  assert.equal(counter.observe(7, 'a').basis, 'replay');
  assert.equal(counter.observe(7.2).delta, 0.2);
  assert.equal(counter.observe(0.2).delta, null);
  assert.equal(counter.observe(0.2).delta, 0);
  assert.equal(counter.observe(undefined).delta, null);
  assert.equal(counter.observe(4).delta, null);
});

test('successive Claude deltas cannot establish a missing start', t => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const { telemetry } = new RunnerStore(db);
  const c = { uid: 'one', provider: 'claude' };
  const event = { session: 'room', source: 'claude-message', id: 'm', usage: { input_tokens: 5, output_tokens: 2 } };
  for (const delta of [true, true, false]) {
    telemetry.response('r', c, { ...event, delta });
    const a = telemetry.summary('r', c);
    assert.equal(a.calls, 1);
    assert.equal(a.coverage, delta ? 'partial' : 'observed');
  }
});

test('a rejected result cannot seed the next cumulative charge, even across a reopen', t => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const c = { uid: 'one', provider: 'claude' };
  let counter = new CostCounter(true);
  const record = (run, id, total) => {
    const meter = new RunnerStore(db).telemetry;
    const costCounter = { id, ...counter.observe(total, id) };
    meter.providerCost(run, c, 'session', costCounter);
    return meter.summary(run, c, { costCounter }).cost;
  };
  assert.equal(record('r1', 'a', 1).usd, 1);
  assert.equal(record('r2', 'b', 3).usd, 2);
  counter = new CostCounter(false);
  assert.equal(record('r3', 'a', 1).usd, null);
  assert.equal(record('r4', 'c', 3.5).usd, null);
  assert.equal(record('r5', 'd', 4).usd, 0.5);
});

test('a new Claude response with incomplete usage cannot inherit inputs or a price', (t) => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const meter = new RunnerStore(db).telemetry;
  const config = { provider: 'claude', uid: 'reader', model: 'claude-sonnet-4-6' };
  for (const [id, usage] of [['output', { output_tokens: 5 }], ['missing', undefined], ['bad', { output_tokens: -1 }]]) {
    const s = new ClaudeSession({ config, command: { prefixArgs: [] } });
    const live = {};
    let feed;
    s.spawnChild = (_, io) => {
      s.child = {};
      feed = e => io.onLine(JSON.stringify({ session_id: id, ...e }));
    };
    s.writeJson = () => {};
    s.on('response_usage', (e) => meter.response(id, config, { ...e, session: id }, live));
    s.start();
    feed({ type: 'system', subtype: 'init' });
    s.sendTurn('synthetic');
    feed({ type: 'assistant', message: { id: 'first', usage: {
      input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 5,
    } } });
    assert.ok(live.usd > 0);
    feed({ type: 'assistant', message: { id: 'second', usage } });
    assert.equal(s.lastStepUsage, null);
    const a = meter.summary(id, config);
    assert.deepEqual([a.input, a.output, a.calls], id === 'output' ? [4, 10, 2] : [4, 5, 1], id);
    assert.deepEqual([a.coverage, a.cost.usd, live.usd], ['partial', null, null], id);
  }
});

test('resumed Claude ignores old streamed blocks, assistant text and results before publishing', t => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const config = { provider: 'claude', uid: 'reader', model: 'test' };
  const draft = [], ends = [], tools = [];
  function open(resumeSessionId) {
    const meter = new RunnerStore(db).telemetry;
    const s = new ClaudeSession({ config, command: { prefixArgs: [] }, resumeSessionId,
      acceptEvent: (session, kind, id) => meter.acceptClaudeEvent(config, session, kind, id) });
    let feed;
    s.spawnChild = (_, io) => {
      s.child = {};
      feed = e => io.onLine(JSON.stringify({ session_id: 'session', ...e }));
    };
    s.writeJson = () => {};
    s.on('text', e => draft.push(e.delta));
    s.on('tool', e => tools.push(e.name));
    s.on('turn_end', e => ends.push(e));
    s.start();
    feed({ type: 'system', subtype: 'init' });
    s.sendTurn('synthetic');
    return feed;
  }
  function answer(feed, id, text, cost) {
    const stream = event => feed({ type: 'stream_event', event });
    stream({ type: 'message_start', message: { id } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    stream({ type: 'message_stop' });
    feed({ type: 'assistant', message: { id, content: [{ type: 'text', text },
      { type: 'tool_use', id, name: 'Read', input: {} }] } });
    feed({ type: 'result', subtype: 'success', is_error: false, result: text, uuid: id, total_cost_usd: cost });
  }
  answer(open(), 'a', 'previous', 1);
  const feed = open('session');
  answer(feed, 'a', 'previous', 1);
  assert.deepEqual(draft, ['previous']);
  assert.deepEqual(tools, ['Read']);
  assert.equal(ends.length, 1);
  answer(feed, 'b', 'current', 2);
  assert.deepEqual(draft, ['previous', 'current']);
  assert.deepEqual(ends.map(e => e.resultText), draft);
  assert.equal(ends[1].costCounter.delta, null);
});

test('capacity, approval and positions are distinct from presence; scoped MCP receipts', async (t) => {
  const { dispatch, hub, runner, get } = await setup(t);
  const messages = dispatch();
  await until(() => runner.execution().agents.some((a) => a.agent_id === 'captain' && a.state === 'waiting for approval'));
  const info = (await get('/api/runner/performance')).execution;
  assert.deepEqual(
    info.slots.map((s) => [s.provider, s.occupied, s.capacity]),
    [
      ['codex', 1, 1],
      ['claude', 1, 1],
    ],
  );
  assert.deepEqual(
    info.waiting.map((w) => w.position),
    [1, 2, 3, 4],
  );
  for (const w of info.waiting) {
    assert.ok(w.received_at && w.queued_at && w.wait_ms >= 0);
    assert.equal(w.execution_at, null);
    assert.equal(w.reason, 'provider capacity');
  }
  const read = (agent, ch = 'general') =>
    executeTool(
      hub.runtime,
      'hub_overview',
      {
        agent,
        execution_channel: ch,
        execution_seq: messages[2].message.seq,
      },
      agent,
      null,
      { boundAgent: agent },
    );
  for (const agent of ['worker1', 'worker2']) {
    const { execution } = await read(agent);
    assert.equal(execution.receipts[0].state, 'queued');
    assert.equal(execution.waiting.length, 4);
    assert.doesNotMatch(JSON.stringify(execution), /NEED_APPROVAL|session_id|command|Check scenario/);
  }
  await assert.rejects(read('worker1', 'all'));
  hub.db.ensureChannel('empty');
  assert.equal((await read('worker1', 'empty')).execution.waiting.length, 0);
  hub.db.setChannelMember('general', 'worker2', 'kick');
  await assert.rejects(read('worker2'), /access|allowed|removed|roster|excluded/i);
});

test('real compaction preserves peak independently from throughput', async (t) => {
  const { turn } = await setup(t);
  const { accounting: a } = await turn('captain', 'PEAK_SAMPLE');
  assert.deepEqual([a.peak.pct, a.current.pct, a.compactions, a.input], [95, 40, 1, 1350]);
});

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const config = { uid: 'instance', provider: 'codex', model: 'gpt-5.4' };
const sample = (id) => ({
  id,
  source: 'codex-last',
  session: 'session',
  model: config.model,
  usage: { inputTokens: 5, outputTokens: 2 },
});

test('reopen a file-backed interrupted run, replay in reverse, rotate, and interleave connections', (t) => {
  const file = path.join(temporary(t), 'state.db');
  const open = () => new RunnerStore(new HubDB(file));
  const s = open();
  const { id } = s.createRun({ agent_id: 'a', channel: 'general', hop: 0 });
  s.updateRun(id, { status: 'running', execution_at: new Date().toISOString() });
  for (let n = 0; n < 50; n++) s.telemetry.response(id, config, sample(`r${n}`));
  s.db.close();
  const r = open(),
    other = open();
  assert.equal(r.getRun(id).status, 'interrupted');
  for (let n = 99; n >= 0; n--) {
    for (const client of [r, other]) client.telemetry.response(id, config, sample(`r${n}`));
  }
  assert.equal(r.telemetry.summary(id).input, 500);
  other.telemetry.response('retry', config, sample('r1'));
  assert.equal(r.telemetry.summary('retry').input, null);
  r.telemetry.response('rotation', config, { ...sample('r1'), session: 'new' });
  assert.equal(other.telemetry.summary('rotation').input, 5);
  r.db.prepare('DELETE FROM runner_runs WHERE id=?').run(id);
  assert.equal(r.telemetry.page(id).length, 0);
  other.telemetry.response('pruned-retry', config, sample('r1'));
  assert.equal(r.telemetry.summary('pruned-retry').input, null);
  r.db.close();
  other.db.close();
});

test('packaged/no Git loaded identity survives disk changes', (t) => {
  const root = temporary(t);
  fs.mkdirSync(path.join(root, 'src'));
  for (const f of ['src/server.mjs', 'cli.mjs', 'package.json']) fs.writeFileSync(path.join(root, f), '{}');
  const loaded = pinRuntime(root),
    old = loaded();
  assert.ok(old.build);
  assert.equal(old.revision, null);
  fs.writeFileSync(path.join(root, 'src/server.mjs'), '// updated');
  const now = loaded('start', 'browser', true);
  assert.equal(now.build, old.build);
  assert.equal(now.diverged, true);
  assert.equal(now.disk, pinRuntime(root)().build);
});

test('a stopped room retains its executor across disk updates and a different exporter', async (t) => {
  const source = temporary(t);
  fs.mkdirSync(path.join(source, 'src'));
  for (const f of ['src/app.js', 'cli.mjs', 'package.json']) fs.writeFileSync(path.join(source, f), '{}');
  const loaded = pinRuntime(source);
  const a = await runnerRoom(1);
  t.after(() => fs.rmSync(a.root, { recursive: true, force: true }));
  let first;
  try {
    a.hub.runtime.provenance = verify => loaded('start', 'declared', verify);
    fs.writeFileSync(path.join(source, 'src/app.js'), '// changed');
    assert.equal(a.hub.runtime.provenance(true).diverged, true);
    a.send('captain', 'METER_SAMPLE');
    first = await until(() => a.runner.store.history().find(row => row.ended_at));
    assert.equal(first.executor, `${loaded().server}+${loaded().build}`);
  } finally {
    await a.hub.close();
  }
  const b = await setup(t, path.join(a.root, 'room'));
  const second = await b.turn('captain', 'PEAK_SAMPLE');
  const { history, runtime } = await b.get('/api/runner/performance');
  assert.notEqual(runtime.build, loaded().build);
  assert.deepEqual(history.map(row => row.executor), [`${runtime.server}+${runtime.build}`, first.executor]);
  const url = '/api/transcript?channel=general';
  const archive = await b.get(url + '&usage=1&format=json');
  assert.equal(archive.implementation.role, 'exporter');
  assert.equal(archive.implementation.build, runtime.build);
  assert.deepEqual(archive.messages.filter(m => m.executor).map(m => m.executor), [first.executor, second.executor]);
  assert.ok((await b.get(url + '&usage=1')).includes('Executor: ' + first.executor));
  assert.ok(!(await b.get(url + '&tools=1&format=json')).messages.some(m => 'executor' in m));
  b.hub.db.db.prepare('UPDATE runner_runs SET executor=NULL WHERE id=?').run(first.id);
  const legacy = await b.get(url + '&usage=1&format=json');
  assert.equal(legacy.messages.find(m => m.seq === first.reply_seq).executor, null);
});

test('legacy timeline and ambiguous timestamps are preserved, not estimated', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE runner_runs(id TEXT PRIMARY KEY,agent_id TEXT,channel TEXT,trigger_seq INTEGER,status TEXT,started_at TEXT,
    ended_at TEXT,hop INTEGER,reply_seq INTEGER,session_id TEXT,cost_usd REAL,error TEXT,timeline_json TEXT);
    INSERT INTO runner_runs VALUES('legacy','old','room',1,'done','then','later',0,2,'',7,'','[{"type":"tool"}]');`);
  const store = new RunnerStore(
    Object.assign(Object.create(HubDB.prototype), { db, ensureRunnerBudgets: null, recordRunnerUsage: null }),
  );
  const [row] = store.history();
  assert.equal(row.cost_usd, 7);
  assert.equal(row.execution_at, null);
  assert.equal(row.executor, null);
  assert.equal(row.accounting, null);
  assert.equal(store.getRunTimeline('legacy').length, 1);
  assert.equal(store.totals()[0].tools, null);
  db.close();
});

test('partial observations, identical anonymous calls and tool outcome privacy', () => {
  const db = new DatabaseSync(':memory:');
  const { telemetry: m } = new RunnerStore(
    Object.assign(Object.create(HubDB.prototype), { db, ensureRunnerBudgets: null, recordRunnerUsage: null }),
  );
  assert.equal(normalizeUsage({ inputTokens: Infinity, outputTokens: '6' }), null);
  for (const usage of [null, {}, { inputTokens: -1 }]) m.response('a', config, { ...sample('bad'), usage });
  for (let i = 0; i < 2; i++) m.response('a', config, sample(null));
  for (const [i, output] of [{ messages: [] }, { conflict: true }].entries()) {
    for (let repeat = 0; repeat < 2; repeat++) m.tool('a', i, 'hub_read', { output, ok: true });
  }
  const a = m.summary('a');
  assert.deepEqual(
    [a.coverage, a.calls, a.input, a.tools, a.families.hub_read.empty, a.families.hub_read.conflicts],
    ['partial', 2, 10, 2, 1, 1],
  );
  db.close();
});

test('invalid cache and reasoning counts stay partial through stream updates and replay', (t) => {
  const hub = new HubDB(':memory:');
  t.after(() => hub.close());
  const { telemetry } = new RunnerStore(hub);
  const c = { ...config, provider: 'claude' };
  const valid = { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 12, cache_creation_input_tokens: 2 };
  const message = { session: 'one', model: 'claude-sonnet-4-6', source: 'claude-message' };
  for (const [id, invalid] of Object.entries({
    read: { cache_read_input_tokens: -1 },
    write: { cache_creation_input_tokens: 0.5 },
    type: { reasoning_tokens: '1' },
    negative: { reasoning_tokens: -1 },
    subset: { reasoning_tokens: 6 },
    total: { total_tokens: 42 },
  })) {
    const live = {};
    for (const usage of [{ ...valid, ...invalid }, valid]) {
      telemetry.response(id, c, { ...message, id, usage }, live);
      const a = telemetry.summary(id, c);
      assert.deepEqual([a.coverage, a.calls, a.cost.usd, live.usd], ['partial', 1, null, null], id);
    }
  }
  telemetry.response('split', c, { ...message, id: 'split', usage: { input_tokens: 3 } });
  telemetry.response('split', c, { ...message, id: 'split', usage: { output_tokens: 2 }, delta: true });
  assert.equal(telemetry.summary('split', c).coverage, 'observed');
  const good = sample('other');
  telemetry.response('other', config, good);
  telemetry.response('other', config, { ...good, usage: { ...good.usage, cachedInputTokens: -1 } });
  assert.equal(telemetry.summary('other').coverage, 'partial');
});

test('reordered watermarks, repeated response sizes, reset between turns and unknown pricing', () => {
  const db = new DatabaseSync(':memory:');
  const s = new RunnerStore(
    Object.assign(Object.create(HubDB.prototype), { db, ensureRunnerBudgets: null, recordRunnerUsage: null }),
  );
  const m = s.telemetry;
  for (const turn of ['a', 'b']) {
    for (const totalTokens of [100, 300, 200, 100, 200])
      m.response(turn, config, {
        session: 's',
        model: 'unpriced-test-model',
        source: 'codex-last',
        turn,
        total: { totalTokens },
        usage: { inputTokens: 80, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5 },
      });
    const a = m.summary(turn, { ...config, model: 'unpriced-test-model' });
    assert.deepEqual([a.input, a.output, a.calls, a.cached, a.reasoning, a.cost.usd], [240, 60, 3, 120, 15, null]);
  }
  db.close();
});

test('summary preserves event order across repeated tools, compaction and provider charges', (t) => {
  const hub = new HubDB(':memory:');
  t.after(() => hub.close());
  const { telemetry: m } = new RunnerStore(hub);
  m.response('r', config, sample('first'));
  m.add('r', 'context', { used: 10, pct: 80 });
  m.providerCost('r', config, 'session', { id: 'a', delta: 1 });
  for (const [i, durationMs] of [Number.MAX_SAFE_INTEGER, 1, 1, 1].entries())
    m.tool('r', i, 'hub_read', { ok: true, durationMs, output: { messages: [] } });
  m.add('r', 'compaction', {});
  m.tool('r', 4, 'other');
  m.providerCost('r', config, 'session', { id: 'b', delta: 0 });
  const events = m.page('r');
  const a = m.summary('r');
  assert.deepEqual([a.calls, a.input, a.tools, a.compactions, a.current, a.peak.used], [1, 5, 5, 1, null, 10]);
  assert.deepEqual([a.cost.source, a.cost.usd, a.families.other.pending], ['provider', 0, 1]);
  assert.deepEqual(a.families.hub_read, {
    calls: 4, errors: 0, pending: 0, conflicts: 0, empty: 4, timed: 4, ms: Number.MAX_SAFE_INTEGER + 1,
  });
  assert.deepEqual(m.page('r'), events);
});

test('cost uncertainty is preserved across mixed models and partial cache reports', () => {
  const db = new DatabaseSync(':memory:');
  const { telemetry: m } = new RunnerStore(
    Object.assign(Object.create(HubDB.prototype), { db, ensureRunnerBudgets: null, recordRunnerUsage: null }),
  );
  const live = {};
  m.response('mixed', config, sample('one'), live);
  m.response(
    'mixed',
    config,
    { ...sample('two'), model: 'unpriced-test-model', usage: { inputTokens: 8, cachedInputTokens: 5, outputTokens: 1 } },
    live,
  );
  const a = m.summary('mixed', config);
  assert.deepEqual([a.input, a.cached, a.uncached, a.cost.mixed, a.cost.usd, live.usd], [13, 5, null, true, null, null]);
  db.close();
});

test('Pruning cannot discard the only unsettled observation before recovery', (t) => {
  const file = path.join(temporary(t), 'pending.sqlite');
  const db = new HubDB(file),
    s = new RunnerStore(db);
  const { id } = s.createRun({ agent_id: 'a', channel: 'general', hop: 0 });
  s.telemetry.response(id, config, sample('unique'));
  s.updateRun(id, { execution_at: new Date().toISOString(), status: 'done', ended_at: new Date().toISOString() });
  for (let i = 0; i < 24; i++)
    s.updateRun(s.createRun({ agent_id: 'a', channel: 'general', hop: 0 }).id, {
      status: 'not_started',
      ended_at: new Date().toISOString(),
    });
  db.pruneRunnerRuns({ keep: 20 });
  db.pruneRunnerRuns({ keep: 20 });
  assert.ok(s.getRun(id));
  db.close();
  for (let i = 0; i < 2; i++) {
    const reopened = new HubDB(file);
    new RunnerStore(reopened);
    try {
      assert.equal(reopened.db.prepare('SELECT sum(input_tokens) n FROM runner_usage').get().n, 5);
    } finally {
      reopened.close();
    }
  }
});

test('Claude aggregate exceeding mixed response coverage never prices unknown calls at a borrowed rate', () => {
  const db = new DatabaseSync(':memory:');
  const { telemetry: m } = new RunnerStore(
    Object.assign(Object.create(HubDB.prototype), { db, ensureRunnerBudgets: null, recordRunnerUsage: null }),
  );
  const c = { ...config, provider: 'claude' };
  for (const model of ['unpriced-test-model', 'gpt-5.4'])
    m.response('run', c, { id: model, model, source: 'claude-message', usage: { input_tokens: 3, output_tokens: 2 } });
  const a = m.summary('run', c, { model: 'gpt-5.4', usage: { input_tokens: 10, output_tokens: 5 } });
  assert.equal(a.input, 10);
  assert.equal(a.cost.usd, null);
  assert.equal(a.coverage, 'partial');
  db.close();
});

test('response ledger reconciles one, two and three hundred calls, duplicate delivery and 65 distinct tools', () => {
  const hub = new HubDB(':memory:');
  const store = new RunnerStore(hub);
  try {
    for (const count of [1, 2, 300]) {
      const run = store.createRun({ agent_id: 'meter', channel: 'general', provider: 'codex' });
      for (let i = 1; i <= count; i++) {
        const response = { ...sample(run.id + i), usage: { inputTokens: i, outputTokens: 3, cachedInputTokens: 1 } };
        store.telemetry.response(run.id, config, response);
        store.telemetry.response(run.id, config, response);
      }
      for (let i = 1; i <= 65; i++) {
        store.telemetry.tool(run.id, i, 'hub_read');
        store.telemetry.tool(run.id, i, 'hub_read', { ok: true, output: { messages: [] } });
      }
      const totals = store.telemetry.summary(run.id, config);
      assert.deepEqual(
        [totals.input, totals.output, totals.cached, totals.calls, totals.tools],
        [(count * (count + 1)) / 2, 3 * count, count, count, 65],
      );
      store.settle(run, totals, true);
      store.settle(run, totals, true);
    }
    const daily = store.db.prepare('SELECT sum(input_tokens) AS n, sum(runs) AS settled FROM runner_budget_daily').get();
    assert.deepEqual([daily.n, daily.settled], [45154, 3]);
  } finally {
    hub.close();
  }
});

test('matching helper usage is counted once without taking over the parent context or reply', async (t) => {
  const { turn, runner, hub } = await setup(t);
  for (const agent of ['captain', 'reviewer']) {
    const row = await turn(agent, 'HELPER_SAMPLE');
    const a = row.accounting;
    assert.doesNotMatch(hub.db.getMessage(row.reply_seq).body, /helper-draft/);
    assert.deepEqual([a.input, a.output, a.calls, a.current.used], [4010, 15, 2, 1003], agent);
    assert.equal(a.cost.mixed, true);
    assert.equal(a.coverage, 'partial');
    assert.equal(runner.store.telemetry.page(row.id).filter((e) => e.data.helper).length, 1);
    assert.doesNotMatch(JSON.stringify(runner.store.telemetry.page(row.id)), /helper-draft/);
  }
});

test('live display follows stream replacements, replay and mixed pricing without exposing identifiers', () => {
  const hub = new HubDB(':memory:');
  try {
    const { telemetry } = new RunnerStore(hub);
    const c = { ...config, provider: 'claude' };
    const live = {};
    const response = { id: 'opaque-message', session: 'opaque-session', model: 'claude-sonnet-4-6', source: 'claude-message' };
    for (const output_tokens of [1, 5, 2, 5]) {
      telemetry.response('r', c, { ...response, usage: { input_tokens: 13, output_tokens } }, live);
    }
    assert.deepEqual([live.input, live.output, live.calls], [13, 5, 1]);
    assert.equal(live.usd, telemetry.summary('r', c).cost.usd);
    telemetry.response(
      'r',
      c,
      { ...response, id: 'opaque-next', model: 'unpriced-test-model', usage: { input_tokens: 22, output_tokens: 3 } },
      live,
    );
    assert.deepEqual([live.input, live.output, live.calls, live.usd], [35, 8, 2, null]);
    assert.doesNotMatch(JSON.stringify(telemetry.page('r')), /opaque-/);
  } finally {
    hub.close();
  }
});

test('reported per-turn charges settle before rate estimates, including zero and unpriced models', () => {
  const hub = new HubDB(':memory:');
  try {
    const store = new RunnerStore(hub);
    for (const [field, price, model] of [
      ['cost_usd', 0.75, 'gpt-5.4'],
      ['total_cost_usd', 0.2, 'unpriced-test-model'],
      ['costUsd', 0, 'gpt-5.4'],
    ]) {
      const row = store.createRun({ agent_id: 'worker', channel: 'general', provider: 'codex' });
      const usage = { input_tokens: 20, output_tokens: 40, [field]: price };
      const summary = store.telemetry.summary(row.id, config, { usageSource: 'codex-result', usage, model });
      assert.deepEqual([summary.cost.source, summary.cost.usd], ['provider', price]);
      store.settle(row, summary, true);
      store.settle(row, summary, true);
    }
    assert.equal(store.totals()[0].reported, 0.95);
    const stale = store.telemetry.summary('unbased', config, { usage: { cost_usd: 1 }, costCounter: { basis: 'unbased' } });
    assert.equal(stale.cost.usd, null);
  } finally {
    hub.close();
  }
});

test('only an active Claude stream identifies an assistant without an id', async (t) => {
  const { turn } = await setup(t);
  const { accounting: a } = await turn('reviewer', 'ANONYMOUS_SAMPLE');
  assert.deepEqual([a.input, a.calls, a.coverage], [400, 2, 'partial']);
});

test('packed refs match the exact branch in the common directory and loose refs win', (t) => {
  const root = temporary(t);
  const git = path.join(root, '.git');
  fs.mkdirSync(path.join(git, 'common', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(git, 'commondir'), 'common\n');
  fs.writeFileSync(path.join(git, 'common', 'packed-refs'), 'a'.repeat(40) + ' refs/heads/main2\n' + 'b'.repeat(40) + ' refs/heads/main\n');
  assert.equal(pinRuntime(root)().revision, 'b'.repeat(40));
  fs.writeFileSync(path.join(git, 'common', 'refs', 'heads', 'main'), 'c'.repeat(40));
  assert.equal(pinRuntime(root)().revision, 'c'.repeat(40));
});

test('routed JSON and SSE models affect accounting while tool rounds keep the requested route', async (t) => {
  const c = { ...config, provider: 'openai-compat' };
  const store = new RunnerStore(new HubDB(path.join(temporary(t), 'room.db')));
  t.after(() => store.db.close());
  const requests = [];
  const adapter = new OpenAICompatSession({
    config: c,
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    toolExecutor: async () => 'ok',
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).model);
      const usage = { prompt_tokens: 1000, completion_tokens: 20 };
      if (requests.length === 3) {
        const chunks = [{ id: 'last', model: 'unlisted-xyz', choices: [{ delta: { content: 'done' } }] }, { usage }];
        return new Response(chunks.map((j) => 'data: ' + JSON.stringify(j) + '\n\n').join(''), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const id = String(requests.length);
      const tool_calls = [{ id, type: 'function', function: { name: 'lookup', arguments: '{}' } }];
      return Response.json({ id, model: id === '1' ? 'gpt-5.4-mini' : undefined, usage, choices: [{ message: { tool_calls } }] });
    },
  });
  let end;
  adapter.on('response_usage', (e) => store.telemetry.response('run', c, e));
  adapter.on('turn_end', (e) => end = e);
  await adapter.sendTurn('hello');
  assert.ok(end.ok, end.error);
  assert.deepEqual(requests, [c.model, c.model, c.model]);
  assert.deepEqual(store.telemetry.page('run').reverse().map(({ data }) => [data.model, data.estimated]), [
    ['gpt-5.4-mini', 0.000432], [c.model, 0.00145], ['unlisted-xyz', null],
  ]);
  assert.deepEqual([end.model, end.costUsd, store.telemetry.summary('run', c, end).cost.usd], ['unlisted-xyz', null, null]);
});

test('conflicting final breakdowns do not invalidate independent totals or recover on replay', (t) => {
  const file = path.join(temporary(t), 'replays.db');
  const hub = new HubDB(file);
  const { telemetry: m } = new RunnerStore(hub);
  for (const n of [1, 2, 300]) {
    for (const field of ['cachedInputTokens', 'reasoningOutputTokens']) {
      const run = field + n, live = {};
      const row = (i, count) => ({
        ...sample(run + '/' + i), usage: { inputTokens: 8, outputTokens: 4, cachedInputTokens: 3, reasoningOutputTokens: 2, [field]: count },
      });
      const original = field === 'cachedInputTokens' ? 3 : 2;
      for (let i = 0; i < n; i++) m.response(run, config, row(i, original), live);
      const price = live.usd;
      assert.ok(price > 0);
      for (const count of [1, original, 1]) {
        m.response(run, config, row(0, count), live);
        const a = m.summary(run, config);
        assert.deepEqual([a.input, a.output, a.calls, a.coverage], [8 * n, 4 * n, n, 'partial']);
        const cache = field === 'cachedInputTokens';
        assert.deepEqual([a.reasoning, a.cached, a.uncached], cache ? [2 * n, null, null] : [null, 3 * n, 5 * n]);
        assert.equal(a.cost.usd, cache ? null : price);
        assert.equal(live.usd, a.cost.usd);
      }
    }
  }
  hub.close();
  const restored = new HubDB(file);
  t.after(() => restored.close());
  const { telemetry } = new RunnerStore(restored);
  telemetry.response('reasoningOutputTokens300', config, {
    ...sample('reasoningOutputTokens300/0'), usage: { inputTokens: 8, outputTokens: 4, cachedInputTokens: 3, reasoningOutputTokens: 2 },
  });
  const a = telemetry.summary('reasoningOutputTokens300', config);
  assert.deepEqual([a.reasoning, a.input, a.calls], [null, 2400, 300]);
});

test('progressive Claude counts are not competing final breakdowns', (t) => {
  const hub = new HubDB(':memory:');
  t.after(() => hub.close());
  const { telemetry: m } = new RunnerStore(hub);
  const c = { ...config, provider: 'claude' };
  const event = { id: 'answer', source: 'claude-message', model: 'claude-sonnet-4-6' };
  const usage = { input_tokens: 7, output_tokens: 6, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, reasoning_tokens: 4 };
  m.response('c', c, { ...event, usage: { ...usage, output_tokens: 1, reasoning_tokens: 0 }, streaming: true });
  m.response('c', c, { ...event, usage: { ...usage, reasoning_tokens: 3 }, delta: true });
  m.response('c', c, { ...event, usage });
  assert.equal(m.summary('c', c).reasoning, 4);
  assert.equal(m.summary('c', c).coverage, 'observed');
  m.response('c', c, { ...event, usage: { ...usage, output_tokens: 1, reasoning_tokens: 0 }, streaming: true });
  m.response('c', c, { ...event, usage: { ...usage, reasoning_tokens: 5 }, delta: true });
  m.response('c', c, { ...event, usage: { ...usage, reasoning_tokens: 5 } });
  const a = m.summary('c', c);
  assert.deepEqual([a.calls, a.input, a.output, a.reasoning, a.coverage], [1, 10, 6, null, 'partial']);
  assert.ok(a.cost.usd > 0);
  m.response('c', c, { ...event, usage: { ...usage, input_tokens: 6, cache_creation_input_tokens: 2 } });
  const b = m.summary('c', c);
  assert.deepEqual([b.input, b.cached, b.created, b.reasoning, b.uncached, b.cost.usd], [10, 2, null, null, null, null]);
  m.providerCost('c', c, 'session', { id: 'charge', delta: 0.12 });
  assert.equal(m.summary('c', c).cost.usd, 0.12);
});

test('Claude client counters survive settlement separately from helper and compaction accounting', async (t) => {
  const parent = { model: 'claude-sonnet-4-6', inputTokens: 1003, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  const helper = { model: 'claude-haiku-4-5', inputTokens: 3007, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  let baseline;
  for (const [suffix, expected] of [
    ['', undefined],
    ['MODELS', [parent, helper]],
    ['MODELS INCOMPLETE', [parent, { model: helper.model, inputTokens: 9999 }]],
  ]) {
    const { turn, get, hub } = await setup(t);
    const row = await turn('reviewer', 'HELPER_SAMPLE COMPACT ' + suffix);
    const { clientModels, input, output, calls, cost, coverage, gaps, compactions } = row.accounting;
    assert.deepEqual(clientModels, expected);
    assert.deepEqual([input, output, calls, coverage, compactions], [4010, 15, 2, 'partial', 1]);
    baseline ??= { cost, gaps };
    assert.deepEqual({ cost, gaps }, baseline);
    assert.deepEqual((await get('/api/runner/performance')).history[0].accounting.clientModels, expected);
    assert.equal(hub.db.getMessage(row.reply_seq).meta.accounting.clientModels, undefined);
    assert.doesNotMatch(JSON.stringify(await get('/api/transcript?channel=general&usage=1&format=json')), /clientModels/);
  }
  const { turn } = await setup(t);
  const { accounting: a } = await turn('reviewer', 'HELPER_SAMPLE COMPACT MODELS MISSING_CHILD');
  assert.deepEqual(a.clientModels, [parent, helper]);
  assert.deepEqual([a.input, a.output, a.calls, a.coverage], [1003, 5, 1, 'partial']);
});

test('an output-only final does not ratify the provisional reasoning count', (t) => {
  const db = new HubDB(':memory:');
  t.after(() => db.close());
  const { telemetry } = new RunnerStore(db);
  const c = { ...config, provider: 'claude' };
  const session = new ClaudeSession({ config: c, command: { prefixArgs: [] } });
  let feed;
  session.spawnChild = (_, io) => {
    session.child = {};
    feed = e => io.onLine(JSON.stringify({ session_id: 's', ...e }));
  };
  session.writeJson = () => {};
  session.on('response_usage', e => telemetry.response('r', c, e));
  session.start();
  feed({ type: 'system', subtype: 'init' });
  session.sendTurn('sample');
  const message = usage => ({ id: 'answer', model: 'claude-sonnet-4-6', usage });
  feed({ type: 'stream_event', event: { type: 'message_start', message: message({ input_tokens: 10, output_tokens: 1, reasoning_tokens: 0 }) } });
  feed({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } });
  feed({ type: 'stream_event', event: { type: 'message_stop' } });
  feed({ type: 'assistant', message: message({ output_tokens: 5 }) });
  feed({ type: 'assistant', message: message({ input_tokens: 10, output_tokens: 5, reasoning_tokens: 3 }) });
  const a = telemetry.summary('r', c);
  assert.deepEqual([a.input, a.output, a.calls, a.reasoning, a.coverage], [10, 5, 1, 3, 'observed']);
});
