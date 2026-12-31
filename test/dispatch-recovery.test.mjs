import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { seatLab, until } from './helpers/seat-lab.mjs';

test('writer death: no replay, exact stopped-copy reconciliation leaves unrelated hold intact', async (t) => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {seatLab,gate,until} from './test/helpers/seat-lab.mjs';
    import {writeSync} from 'node:fs';
    const h=await seatLab(['a','b',['other','claude']],{brain:()=>gate().wait});
    h.db.db.exec(\`CREATE TEMP TRIGGER reject BEFORE UPDATE OF dispatched_at ON runner_runs
      BEGIN SELECT RAISE(ABORT,'stamp'); END\`);
    h.say('a');h.say('other');await until(()=>h.live().length===2);
    writeSync(1, JSON.stringify({root:h.root,path:h.db.dbPath,run:h.runs('a')[0].id}));
    process.exit(71);
  `,
    ],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(result.status, 71, result.stderr);
  const { root, path, run } = JSON.parse(result.stdout);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = join(root, 'copy');
  cpSync(join(root, 'room'), join(copy, 'room'), { recursive: true });
  const before = await seatLab([], { dir: copy });
  try {
    assert.equal(before.runner.stopping.size, 2);
    assert.ok(before.runner.hasAttempt(run));
    before.say('b');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(before.turns.length, 0);
  } finally {
    await before.close({ keep: true });
  }
  // Child process and its in-process fakes are dead; no tools or task grants.
  const sql = new DatabaseSync(join(copy, relative(root, path)));
  try {
    sql.exec('BEGIN IMMEDIATE');
    const remove = sql.prepare(`DELETE FROM runner_open_turns
      WHERE run = :run AND agent = :agent AND provider = :provider AND folder = :folder
        AND (SELECT resources FROM runner_effects WHERE run = :run) IS :resources
        AND (SELECT effects FROM runner_effects WHERE run = :run) IS :effects
        AND (SELECT account FROM runner_turn_accounts WHERE run = :run) IS :account`);
    const record = sql.prepare(`SELECT * FROM runner_open_turns LEFT JOIN runner_effects USING(run)
      LEFT JOIN runner_turn_accounts USING(run) WHERE run = ?`).get(run);
    assert.equal(remove.run({ ...record, agent: 'b' }).changes, 0);
    assert.equal(remove.run({ ...record, account: null }).changes, 0);
    assert.equal(remove.run({ ...record, effects: 1 }).changes, 0);
    assert.equal(remove.run(record).changes, 1);
    assert.equal(sql.prepare('SELECT count(*) n FROM runner_effects WHERE run=?').get(run).n, 0);
    assert.equal(sql.prepare('SELECT count(*) n FROM runner_turn_accounts WHERE run=?').get(run).n, 0);
    sql.exec('COMMIT');
    assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    sql.close();
  }
  const after = await seatLab([], { dir: copy });
  t.after(() => after.close({ keep: true }));
  assert.deepEqual(
    [...after.runner.stopping].map((x) => x.agent),
    ['other'],
  );
  after.say('b', 'fresh authorization');
  await until(() => after.turns.length);
  assert.deepEqual(
    after.turns.map((x) => x.id),
    ['b'],
  );
});

test('no reservation means no send; synchronous completion wins over later rejection', async (t) => {
  const h = await seatLab(['a', 'b']);
  t.after(() => h.close());
  h.db.db.exec('CREATE TEMP TRIGGER deny BEFORE INSERT ON runner_open_turns BEGIN SELECT RAISE(IGNORE); END');
  h.say('a');
  await h.idle();
  assert.equal(h.turns.length, 0);
  h.db.db.exec('DROP TRIGGER deny');
  h.say('a');
  await h.idle();
  const s = h.runner.agents.get('a').session;
  s.sendTurn = () => {
    s.emit('turn_end', { ok: true, resultText: 'ok' });
    return Promise.reject(Error('late'));
  };
  h.say('a');
  h.say('b');
  await h.idle();
  assert.equal(h.runs('a').at(-1).status, 'done');
  assert.equal(h.turns.filter((x) => x.id === 'b').length, 1);
  assert.equal(h.runner.stopping.size, 0);
});

test('Codex start transport failure is not a terminal RPC rejection', async () => {
  const { CodexAppServerSession } = await import('../src/runners/adapters/codex-app-server.mjs');
  for (const rpcRejected of [false, true]) {
    const session = new CodexAppServerSession({ config: { model: 'test' } });
    Object.assign(session, { child: {}, initialized: true, threadReady: true, sessionId: 'test' });
    session.rpcRequest = async (method) => {
      assert.equal(method, 'turn/start');
      throw Object.assign(Error('lost response'), { rpcRejected });
    };
    const ends = [];
    session.on('turn_end', (e) => ends.push(e));
    if (rpcRejected) await session.sendTurn('check');
    else await assert.rejects(session.sendTurn('check'), /lost response/);
    assert.equal(session.busy, !rpcRejected);
    assert.equal(ends.length, Number(rpcRejected));
  }
});

test('four-column rollback writer still works; missing effect record rolls back the entire reservation', async (t) => {
  const h = await seatLab(['a']);
  t.after(() => h.close());
  const sql = h.db.db;
  sql.exec(`INSERT INTO runner_open_turns VALUES ('old','a','codex','');
    DELETE FROM runner_open_turns WHERE run='old';
    CREATE TEMP TRIGGER missing BEFORE INSERT ON runner_effects BEGIN SELECT RAISE(IGNORE); END;`);
  h.say('a');
  await h.idle();
  assert.equal(h.turns.length, 0);
  assert.equal(sql.prepare('SELECT count(*) n FROM runner_open_turns').get().n, 0);
  sql.exec('DROP TRIGGER missing');
  sql.exec('CREATE TEMP TRIGGER account_fault BEFORE INSERT ON runner_turn_accounts BEGIN SELECT RAISE(IGNORE); END;');
  h.say('a', 'account');
  await h.idle();
  assert.equal(h.turns.length, 0);
  assert.equal(sql.prepare('SELECT count(*) n FROM runner_open_turns').get().n, 0);
  assert.equal(sql.prepare('SELECT count(*) n FROM runner_effects').get().n, 0);
  sql.exec('DROP TRIGGER account_fault');
  h.say('a', 'fresh');
  await h.idle();
  assert.equal(h.turns.length, 1);
  assert.equal(sql.prepare('SELECT count(*) n FROM runner_effects').get().n, 0);
});
