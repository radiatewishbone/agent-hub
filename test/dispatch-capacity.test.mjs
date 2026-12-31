import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { PerTurnSession } from '../src/runners/adapters/per-turn.mjs';
import { StdioSession } from '../src/runners/adapters/shared.mjs';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

for (const mode of ['lost response', 'rejected cancellation', 'unverified evidence']) {
  test(`a live Claude turn protects its folder and wakes Codex after ${mode}`, async (t) => {
    const starts = [];
    class Session extends StdioSession {
      stop() {
        return false;
      }
      interrupt() {
        return Promise.reject(Error('unknown'));
      }
      sendTurn() {
        starts.push(this.config.id);
        if (this.config.id === 'b') this.emit('turn_end', { ok: true, resultText: 'ok' });
        else if (mode === 'lost response') throw Error('lost');
        else if (mode === 'unverified evidence') this.emit('unverified', 'unknown');
      }
    }
    const h = await seatLab([['a', 'claude'], 'b'], {
      options: { runnerSessionFactory: (_, o) => new Session({ ...o, cwd: o.config.cwd }) },
    });
    t.after(h.close);
    for (const id of ['a', 'b']) h.runner.updateAgent(id, { cwd: h.root });
    h.say('a');
    await until(() => starts.length);
    const ctx = h.runner.agents.get('a').current;
    if (mode === 'rejected cancellation') assert.equal(await h.runner.cancelRun(ctx.run_id), false);
    await until(() => h.runner.execution().shutdown?.length);
    assert.throws(() => h.db.guardRunnerEffects(h.root), /effects/);
    h.say('b');
    await until(() => h.runner.listQueue('b').length);
    await tick();
    assert.equal(h.runner.execution().waiting[0].reason, 'workspace effects');
    assert.equal(h.runner.execution().slots.find((x) => x.provider === 'claude').occupied, 1);
    assert.deepEqual(starts, ['a']);
    ctx.session.emit('turn_end', { ok: true, resultText: 'ok' });
    await until(() => starts.includes('b'));
    assert.deepEqual(starts, ['a', 'b']);
    assert.doesNotThrow(() => h.db.guardRunnerEffects(h.root));
  });
}

for (const raw of ['[]', '[{}]', '{', 'null', '[{"root":1}]']) {
  test(`damaged reservation remains inspectable and blocks workspace reuse: ${raw}`, async (t) => {
    let h = await seatLab(['a', ['b', 'claude']]);
    h.runner.updateAgent('b', { cwd: h.root });
    h.runner.store.reserveTurn('prior', 'a', 'codex', h.root, [], 'default');
    h.db.db.prepare('UPDATE runner_effects SET resources=?').run(raw);
    await h.close({ keep: true });
    h = await seatLab([], { dir: h.root });
    t.after(h.close);
    assert.equal(h.runner.execution().shutdown[0].incomplete, true);
    assert.equal(h.db.db.prepare('SELECT resources FROM runner_effects').get().resources, raw);
    assert.throws(() => h.db.guardRunnerEffects(h.root), /effects/);
    h.say('b');
    await until(() => h.runner.listQueue('b').length);
    await tick();
    assert.equal(h.runner.execution().waiting[0].reason, 'workspace effects');
    assert.equal(h.turns.length, 0);
  });
}

test('an alias shares the login slot and wait reason', async (t) => {
  const g = gate();
  const h = await seatLab(['a', 'b'], {
    brain: async () => {
      await g.wait;
      return { text: 'ok' };
    },
  });
  t.after(async () => {
    g.open();
    await h.close();
  });
  const real = join(h.root, 'login'),
    alias = join(h.root, 'alias');
  mkdirSync(real);
  symlinkSync(real, alias, 'junction');
  h.runner.updateAgent('a', { env: { CODEX_HOME: real } });
  h.runner.updateAgent('b', { env: { CODEX_HOME: alias } });
  h.say('a');
  await until(() => h.live().includes('a'));
  h.say('b');
  await until(() => h.runner.listQueue('b').length);
  await tick();
  const { slots, waiting } = h.runner.execution();
  assert.equal(slots[0].capacity, 1);
  assert.equal(waiting[0].reason, 'provider capacity');
  assert.deepEqual(h.live(), ['a']);
});

for (const mode of ['default', 'legacy default', 'legacy alias', 'missing alias']) {
  test(`recovered login protects an explicit default: ${mode}`, async (t) => {
    let h = await seatLab(['a', 'b']);
    const root = h.root,
      home = join(root, '.codex'),
      alias = join(root, 'alias');
    mkdirSync(home);
    if (mode.includes('alias')) symlinkSync(home, alias, 'junction');
    if (mode.includes('alias')) h.runner.updateAgent('a', { env: { CODEX_HOME: alias } });
    const folder = mode.includes('alias') ? alias : home;
    const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
    const account =
      mode === 'default'
        ? 'default'
        : createHash('sha256')
            .update('codex||' + key + '|')
            .digest('hex');
    h.runner.store.reserveTurn('prior', 'a', 'codex', '', []);
    h.db.db.prepare('INSERT INTO runner_turn_accounts VALUES (?,?)').run('prior', account);
    await h.close({ keep: true });
    if (mode === 'missing alias') unlinkSync(alias);
    h = await seatLab([], { dir: root, options: { runnerEnv: { HOME: root, TMPDIR: root, PATH: root, CODEX_HOME: home } } });
    t.after(h.close);
    h.say('b');
    await until(() => h.runner.listQueue('b').length);
    await tick();
    assert.equal(h.runner.execution().waiting[0].reason, 'provider capacity');
    assert.equal(h.turns.length, 0);
    assert.equal(h.db.db.prepare('SELECT account FROM runner_turn_accounts').get().account, account);
  });
}

for (const mode of ['success', 'unclean exit', 'interrupted']) {
  test(`Windows per-turn result: ${mode}`, async (t) => {
    class Session extends PerTurnSession {
      interrupt() {
        return true;
      }
      sendTurn() {
        this.processGroup = 12345;
        if (mode === 'interrupted') h.runner.interrupt('a');
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        try {
          Object.defineProperty(process, 'platform', { value: 'win32' });
          this.emit('turn_end', { ok: true, resultText: 'ok', cleanExit: mode !== 'unclean exit' });
        } finally {
          Object.defineProperty(process, 'platform', original);
        }
      }
    }
    const h = await seatLab(['a'], {
      options: { runnerSessionFactory: (_, o) => new Session({ ...o, kind: 'codex', cwd: o.config.cwd }) },
    });
    t.after(h.close);
    h.runner.updateAgent('a', { cwd: h.root });
    h.say('a');
    await h.idle();
    if (mode === 'success') {
      h.say('a');
      await until(() => h.runs('a').length === 2);
      await h.idle();
      assert.deepEqual(
        h.runs('a').map((r) => r.status),
        ['done', 'done'],
      );
      assert.equal(h.runner.stopping.size, 0);
    } else assert.equal(h.runner.execution().shutdown[0].effects, true);
  });
}

for (const stage of ['roomOrigin', 'onBeforeTurn']) {
  test(`configuration changed during ${stage} preserves the other login's pending approval`, async (t) => {
    const g = gate();
    const h = await seatLab(['a', 'b'], { brain: async ({ id, ask }) => {
      if (id === 'b') await ask('echo pending');
      return { text: 'ok' };
    } });
    t.after(async () => { g.open(); await h.close(); });
    const login = join(h.root, 'shared');
    h.runner.updateAgent('b', { accountFolder: login });
    h.say('b');
    const pending = () => h.runner.store.listApprovals({ status: 'pending' })[0];
    const approval = await until(pending);
    let entered = false;
    h.runner[stage] = async () => { entered = true; await g.wait; };
    h.say('a');
    await until(() => entered);
    h.runner.updateAgent('a', stage === 'roomOrigin' ? { accountFolder: login } : { cwd: login });
    g.open();
    await until(() => h.runs('a')[0].ended_at);
    assert.equal(h.runs('a')[0].block_code, 'configuration_changed');
    assert.equal(h.runs('a')[0].dispatched_at, null);
    assert.equal(pending().id, approval.id);
    assert.throws(() => h.runner.retryRun(h.runs('a')[0].id), /fresh request/i);
    assert.deepEqual(h.live(), ['b']);
    h.say('a', 'fresh');
    if (stage === 'roomOrigin') await until(() => h.runner.listQueue('a').length);
    else await until(() => h.turns.length === 2);
    h.runner.decideApproval(approval.id, { decision: 'deny' });
    await h.idle();
    assert.deepEqual(h.turns.map(t => t.id), ['b', 'a']);
  });
}

test('a repointed default protects both logins on restart and leaves an unrelated lane free', async (t) => {
  let h = await seatLab(['a', 'b', 'c', 'd']);
  const home = join(h.root, '.codex'), original = join(h.root, 'original');
  h.runner.updateAgent('b', { accountFolder: original });
  h.runner.updateAgent('d', { accountFolder: join(h.root, 'independent') });
  symlinkSync(original, home, 'junction');
  h.runner.store.reserveTurn('prior', 'a', 'codex', '', [], 'default');
  assert.match(h.db.db.prepare('SELECT account FROM runner_turn_accounts').get().account, /^default:[a-f0-9]{64}$/);
  await h.close({ keep: true });
  unlinkSync(home);
  mkdirSync(home);
  h = await seatLab([], { dir: h.root });
  t.after(h.close);
  for (const id of ['b', 'c', 'd']) h.say(id);
  await until(() => h.runs('d')[0]?.ended_at);
  assert.deepEqual(h.runner.execution().waiting.map(w => w.reason), ['provider capacity', 'provider capacity']);
  assert.deepEqual(h.turns.map(t => t.id), ['d']);
});

for (const provider of ['codex', 'claude']) {
  test(`a persistent ${provider} session cannot follow a repointed login alias`, async (t) => {
    const starts = [];
    class Session extends StdioSession {
      get alive() { return true; }
      stop() { return true; }
      sendTurn() {
        this.login ??= realpathSync.native(this.config.env[provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']);
        starts.push(this.login);
        this.emit('turn_end', { ok: true, resultText: 'ok' });
      }
    }
    const h = await seatLab([['a', provider], 'b'], { options: { runnerSessionFactory: (_, o) => new Session(o) } });
    t.after(h.close);
    const alias = join(h.root, 'alias');
    for (const target of ['one', 'two']) {
      const path = join(h.root, target);
      mkdirSync(path);
      symlinkSync(path, alias, 'junction');
      if (!starts.length) h.runner.updateAgent('a', { accountFolder: alias });
      h.say('a');
      await until(() => starts.length === (target === 'one' ? 1 : 2));
      await h.idle();
      assert.equal(starts.at(-1), realpathSync.native(path));
      unlinkSync(alias);
    }
  });
}

test('a recovered workspace blocks case aliases on case-insensitive volumes', async (t) => {
  let h = await seatLab(['a', ['b', 'claude']]);
  t.after(() => h.close());
  const cwd = join(h.root, 'shared'), alias = join(h.root, 'Shared');
  mkdirSync(cwd);
  if (!existsSync(alias)) return t.skip('case-sensitive volume');
  h.runner.updateAgent('b', { cwd });
  h.runner.store.reserveTurn('prior', 'a', 'codex', '', [{ root: alias, repo: '' }], 'default');
  await h.close({ keep: true });
  h = await seatLab([], { dir: h.root });
  h.say('b');
  await until(() => h.runner.listQueue('b').length);
  await tick();
  assert.equal(h.runner.execution().waiting[0].reason, 'workspace effects');
  assert.equal(h.turns.length, 0);
});

test('retargeting a login alias during preparation rejects the unsent turn', async (t) => {
  const h = await seatLab(['a', 'b']);
  t.after(h.close);
  const alias = join(h.root, 'alias'), login = join(h.root, 'login');
  mkdirSync(login);
  symlinkSync(login, alias, 'junction');
  h.runner.updateAgent('a', { accountFolder: alias });
  h.runner.onBeforeTurn = () => {
    unlinkSync(alias);
    mkdirSync(alias);
  };
  h.say('a');
  await h.idle();
  assert.equal(h.runs('a')[0].block_code, 'configuration_changed');
  assert.equal(h.turns.length, 0);
  assert.equal(h.db.db.prepare('SELECT count(*) n FROM runner_open_turns').get().n, 0);
});
