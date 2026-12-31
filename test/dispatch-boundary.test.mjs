import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

const stampFault = `CREATE TEMP TRIGGER stamp BEFORE UPDATE OF dispatched_at ON runner_runs
  WHEN NEW.agent_id='a' AND NEW.dispatched_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'stamp'); END`;
for (const mode of ['stamp', 'interrupt', 'delete', 'throw', 'reject', 'interrupt-rejected', 'release'])
  test(`dispatch boundary: ${mode}`, async (t) => {
    const g = gate();
    const h = await seatLab(['a', 'b', ['other', 'claude']], {
      brain: async ({ id, n }) => {
        if (id === 'a' && n === 2) await g.wait;
        return { text: 'ok' };
      },
    });
    t.after(async () => {
      g.open();
      await h.close();
    });
    h.say('a');
    await h.idle();
    const s = h.runner.agents.get('a').session,
      send = s.sendTurn.bind(s);
    const sql = h.db.db;
    if (mode === 'release')
      sql.exec(`CREATE TEMP TRIGGER keep BEFORE DELETE ON runner_open_turns
    WHEN OLD.agent='a' BEGIN SELECT RAISE(ABORT,'release'); END`);
    else if (['throw', 'reject'].includes(mode))
      s.sendTurn = (...args) => {
        send(...args);
        if (mode === 'throw') throw Error('ambiguous');
        return Promise.reject(Error('ambiguous'));
      };
    else sql.exec(stampFault);
    s.stop = () => false;
    h.say('a');
    await until(() => h.live().includes('a'));
    h.say('b');
    h.say('other');
    if (mode === 'delete') h.runner.deleteAgent('a');
    if (mode === 'release') g.open();
    if (mode === 'interrupt-rejected') {
      s.interrupt = () => Promise.reject(Error('not confirmed'));
      h.runner.interrupt('a');
    }
    await until(() => h.turns.some((x) => x.id === 'other'));
    await sleep(80);
    assert.equal(h.turns.filter((x) => x.id === 'b').length, 0);
    assert.equal(sql.prepare("SELECT count(*) n FROM runner_open_turns WHERE agent='a'").get().n, 1);
    assert.equal(h.runner.execution().shutdown?.[0].agent, 'a');
    if (mode === 'release') {
      sql.exec('DROP TRIGGER keep');
      s.emit('exit');
    }
    if (mode === 'interrupt') h.runner.interrupt('a');
    g.open();
    await until(() => h.turns.some((x) => x.id === 'b'));
    s.emit('exit');
    s.emit('exit');
    await sleep(40);
    assert.equal(h.overlap(), 1);
    assert.equal(h.turns.filter((x) => x.id === 'b').length, 1);
  });

test('a rejected individual stop keeps its login occupied without cancelling other requests', async (t) => {
  const g = gate();
  const h = await seatLab(['a', 'b', 'other'], {
    brain: async ({ id }) => {
      if (id === 'a') await g.wait;
      return { text: 'ok' };
    },
  });
  t.after(async () => {
    g.open();
    await h.close();
  });
  h.runner.agents.get('other').config.env = { CODEX_HOME: h.root + '/separate' };
  h.say('a');
  await until(() => h.live().includes('a'));
  const active = h.runner.agents.get('a').current;
  active.session.interrupt = async () => {
    throw Error('no reply');
  };
  h.say('b');
  assert.equal(await h.runner.cancelRun(active.run_id), false);
  h.say('other');
  await until(() => h.turns.some((turn) => turn.id === 'other'));
  assert.equal(h.runner.execution().shutdown[0].run, active.run_id);
  assert.equal(
    h.turns.some((turn) => turn.id === 'b'),
    false,
  );
  g.open();
  await h.idle();
  assert.equal(h.turns.filter((turn) => turn.id === 'b').length, 1);
  assert.equal(h.runner.execution().shutdown, undefined);
});
