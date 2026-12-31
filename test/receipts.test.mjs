import assert from 'node:assert/strict';
import test from 'node:test';
import { executeTool, MCP_TOOLS } from '../src/mcp-core.mjs';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

const room = async (t, ids, options) => { const h = await seatLab(ids, options); t.after(() => h.close()); return h; };
const only = (posted) => { const [e] = posted.delivery.execution; return { status: e.status, start: e.start, waiting_on: e.waiting_on, holder: e.holder }; };
const holding = (...ids) => { const g = gate(); return { g, brain: async (turn) => { if (ids.includes(turn.id)) await g.wait; return { text: 'ok' }; } }; };
const running = (h, id) => until(() => h.live().includes(id), `@${id}`);

test('a sender whose own turn is in the way is told so, and is not told to end it', async (t) => {
  const { g, brain } = holding('lead');
  const h = await room(t, ['lead', 'w', ['r', 'claude']], { brain });
  h.say('lead'); await running(h, 'lead');
  const post = h.as('lead', ['w', 'r']);
  const [w, r] = post.delivery.execution;
  assert.deepEqual([w.status, w.start, w.waiting_on, w.holder], ['queued', 'waiting', 'your_turn', undefined]);
  assert.deepEqual([r.status, r.start, r.waiting_on], ['queued', 'unconfirmed', null], 'accepted, with no claim that it has started');
  assert.equal(post.warnings.length, 1);
  assert.match(post.warnings[0], /@w accepted this but cannot start until your current turn ends/);
  assert.match(post.warnings[0], /hub_wait.*slot/);
  assert.match(post.warnings[0], /does not promise to bring you back/);
  assert.doesNotMatch(post.warnings[0], /end your turn (?:now|to)/i);
  // A repeat waits behind the first one, and both still wait for the same turn.
  assert.equal(only(h.as('lead', 'w', 'again')).waiting_on, 'your_turn');
  assert.equal(h.turns.filter((x) => x.id === 'w').length, 0, 'the warning was true');
  g.open(); await h.idle();
  assert.ok(h.turns.find((x) => x.id === 'w').start >= h.turns.find((x) => x.id === 'lead').end);
});

test('each other constraint has its own reason', async (t) => {
  const { g, brain } = holding('a', 'c');
  const h = await room(t, ['a', 'b', ['c', 'claude'], ['d', 'claude']], { brain });
  h.say('a'); h.say('c'); await running(h, 'a'); await running(h, 'c');
  assert.deepEqual(only(h.say('b')), { status: 'queued', start: 'waiting', waiting_on: 'provider_capacity', holder: 'a' });
  assert.deepEqual(only(h.say('c', 'more')), { status: 'queued', start: 'waiting', waiting_on: 'agent_busy', holder: undefined });
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 2 });
  assert.equal(only(h.say('d')).waiting_on, 'memory_capacity');
  h.runner.setMemoryPressurePolicy({ paused: true });
  assert.equal(only(h.say('d')).waiting_on, 'memory_pause');
  h.runner.setMemoryPressurePolicy({});
  h.runner.pause();
  const paused = h.say('d');
  assert.equal(only(paused).waiting_on, 'paused');
  assert.match(paused.warnings.join(), /starts when the agents are resumed/, 'the existing notice stays');
  h.runner.resume(); g.open(); await h.idle();
});

test('a memory cap held only by the sender counts as its own turn, on any provider', async (t) => {
  const { g, brain } = holding('lead');
  const h = await room(t, [['lead', 'claude'], ['w', 'antigravity', { model: '' }]], { brain });
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 1 });
  h.say('lead'); await running(h, 'lead');
  assert.equal(only(h.as('lead', 'w')).waiting_on, 'your_turn');
  g.open(); await h.idle();
});

test('a receipt never names an agent or room the sender cannot see', async (t) => {
  const { g, brain } = holding('secretive');
  const h = await room(t, ['secretive', 'w', ['asker', 'claude']], { brain, channels: ['private-room'] });
  h.say('secretive', 'x', { channel: 'private-room' }); await running(h, 'secretive');
  const post = h.as('asker', 'w');
  assert.deepEqual(only(post), { status: 'queued', start: 'waiting', waiting_on: 'provider_capacity', holder: undefined });
  assert.doesNotMatch(JSON.stringify([post.delivery, post.warnings]), /secretive|private-room|run_/);
  const seen = await executeTool(h.hub.runtime, 'hub_overview', { agent: 'asker', execution_channel: 'general', execution_seq: post.message.seq }, 'asker', null, { boundAgent: 'asker' });
  assert.doesNotMatch(JSON.stringify(seen.execution), /secretive|private-room/);
  g.open(); await h.idle();
});

test('a sealed blind answer in the same room is not named as the holder', async (t) => {
  const { g, brain } = holding('x');
  const h = await room(t, ['x', 'w', ['y', 'claude'], ['asker', 'claude']], { brain });
  h.db.ensureChannel('general');
  h.runner.dispatchCompare({ channel: 'general', agents: ['x', 'y'], prompt: 'compare', sender: 'human', defaultHuman: 'human', actor: 'human', blind: true });
  await running(h, 'x');
  const { seq } = h.runner.agents.get('x').current.msg;
  const hidden = h.db.isMessageHiddenForViewer(h.db.getMessage(seq), 'asker');
  assert.equal(only(h.as('asker', 'w')).holder, hidden ? undefined : 'x');
  g.open(); await h.idle();
});

test('existing receipt fields are unchanged; a refusal claims no start; tool text does not promise one', async (t) => {
  const h = await room(t, [['a', 'claude', { enabled: false }], ['b', 'claude']]);
  const post = h.say(['a', 'b']);
  const by = Object.fromEntries(post.delivery.execution.map((e) => [e.agent, e]));
  assert.deepEqual([by.a.status, by.a.reason, by.a.start], ['blocked', 'runner_disabled', undefined]);
  assert.deepEqual([by.b.status, by.b.reason, by.b.seq], ['queued', undefined, post.message.seq]);
  assert.deepEqual(post.delivery.delivered, [{ agent: 'b', via: 'managed' }]);
  await h.idle();
  const text = MCP_TOOLS.map((x) => x.description).join('\n');
  assert.doesNotMatch(text, /instantaneous/i);
  assert.match(MCP_TOOLS.find((x) => x.name === 'hub_post').description, /enter a queue/);
});

test('capacity counts enabled agents by cached login and never returns account paths or starts a probe', async t => {
  const h = await room(t, ['a', 'b']);
  const configs = [...h.runner.agents.values()].map(st => st.config);
  const other = { provider: 'codex', env: { CODEX_HOME: h.root + '/other-account' } };
  configs.push({ ...other, id: 'x' }, { ...other, id: 'y' }, { provider: 'claude', id: 'z' },
    { provider: 'gemini', id: 'off', enabled: false });
  const unknown = h.runner.capacity(configs);
  assert.equal(h.runner.codexLogins.size, 0);
  assert.deepEqual(unknown.limits, { codex: 2, claude: 1, gemini: 0 });
  assert.equal(unknown.slots, 3);
  assert.deepEqual(unknown.lanes, { a: 1, b: 1, x: 2, y: 2 });
  assert.doesNotMatch(JSON.stringify(unknown), /other-account|CODEX_HOME/);
  assert.equal(unknown.notices.length, 2);
  h.say('a'); await h.idle();
  const login = [...h.runner.codexLogins.values()][0];
  login.kind = 'api-key';
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 2 });
  const independent = h.runner.capacity(configs);
  assert.equal(independent.limits.codex, 3);
  assert.equal(independent.slots, 2);
  assert.deepEqual(independent.lanes, { x: 1, y: 1 });
  assert.deepEqual(independent.notices.map(n => n.id), ['shared-login', 'memory-limit']);
});

test('a different account can start while another waits for the original account to finish', async t => {
  const { g, brain } = holding('a');
  const h = await room(t, ['a', 'b', 'c'], { brain });
  h.say('a'); await running(h, 'a');
  h.say('b');
  h.runner.updateAgent('c', { env: { CODEX_HOME: h.root + '/other-account' } });
  const [delivery] = h.as('a', 'c').delivery.execution;
  assert.equal(delivery.start, 'unconfirmed');
  await until(() => h.turns.some(x => x.id === 'c'));
  assert.equal(h.turns.some(x => x.id === 'b'), false);
  g.open(); await h.idle();
  assert.deepEqual(h.turns.map(x => x.id), ['a', 'c', 'b']);
});

test('two leads holding all memory slots can hand off without either being the sole blocker', async t => {
  const gates = { lead: gate(), peer: gate() };
  const h = await room(t, ['lead', ...['peer', 'first', 'second', 'free'].map(id => [id, 'claude'])], {
    brain: async ({ id }) => { await gates[id]?.wait; return { text: 'ok' }; },
  });
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 2 });
  h.say('lead'); await running(h, 'lead');
  assert.deepEqual(h.as('lead', 'free').delivery.warnings, []);
  await until(() => h.turns.some(x => x.id === 'free' && x.end));
  h.say('peer'); await running(h, 'peer');
  for (const [sender, worker] of [['lead', 'first'], ['peer', 'second']]) {
    const { current, config } = h.runner.agents.get(sender);
    const scope = { boundAgent: sender, managedProof: { uid: config.uid, run: current.run_id, parent: current.msg.seq } };
    const post = await executeTool(h.hub.runtime, 'hub_post', { body: 'review', to: [worker] }, '', null, scope);
    assert.equal(only(post).waiting_on, 'memory_capacity');
    assert.match(post.delivery.warnings.join(), /waiting holds your slot.*finish your turn/i);
    assert.doesNotMatch(post.delivery.warnings.join(), /@lead|@peer|cannot start until/i);
  }
  assert.deepEqual(h.say('free').delivery.warnings, []);
  assert.deepEqual(h.as('free', 'first').delivery.warnings, []);
  assert.equal(h.turns.length, 3);
  gates.peer.open();
  await until(() => h.turns.some(x => x.id === 'first'));
  assert.ok(h.live().includes('lead'));
  gates.lead.open(); await h.idle();
  assert.equal(h.turns.filter(x => x.id === 'second').length, 1);
});
