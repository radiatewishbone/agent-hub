import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubDB } from '../src/db.mjs';
import { Tasks } from '../src/tasks.mjs';
import { RunnerStore } from '../src/runners/store.mjs';

for (const cut of ['transaction', 'enqueue', 'dispatch', 'settlement', 'publication', 'correction']) {
  test(`Unclean shutdown during ${cut}`, async (t) => {
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cut-')));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
    const child = fork(new URL('./fixtures/task-cut.mjs', import.meta.url), [cut], {
      cwd,
      env: { ...process.env, HOME: cwd, TMPDIR: cwd },
      execArgv: ['--no-warnings'],
      timeout: 30000,
    });
    const [code, signal] = await once(child, 'exit');
    assert.equal(fs.readFileSync(path.join(cwd, 'checkpoint'), 'utf8'), cut);
    if (process.platform === 'win32') assert.notEqual(code, 0);
    else assert.equal(signal, 'SIGKILL');
    const file = fs.readFileSync(path.join(cwd, 'location'), 'utf8');
    const sent = !['transaction', 'enqueue'].includes(cut),
      metered = sent && cut !== 'dispatch';
    for (let pass = 0; pass < 2; pass++) {
      const db = new HubDB(file);
      try {
        const store = new RunnerStore(db),
          tasks = new Tasks({ db });
        tasks.recover();
        const rows = (q) => db.db.prepare(q).all();
        assert.equal(rows('PRAGMA integrity_check')[0].integrity_check, 'ok');
        assert.equal(rows('PRAGMA foreign_key_check').length, 0);
        const [task] = rows('SELECT id FROM tasks'),
          id = task.id;
        const attempts = rows('SELECT * FROM task_attempts');
        assert.equal(attempts.length, Number(cut !== 'transaction'));
        assert.equal(rows("SELECT * FROM task_events WHERE action='start' AND receipt IS NOT NULL").length, attempts.length);
        assert.equal(store.history().length, attempts.length);
        const [p] = attempts;
        assert.equal(Boolean(p?.dispatched), sent);
        if (cut === 'enqueue') assert.equal(p.outcome, 'not_started');
        if (sent && cut !== 'settlement' && !(cut === 'correction' && pass)) {
          assert.equal(tasks.grant(id).held, 1);
          assert.equal(p.outcome, 'unknown after restart');
          assert.equal(tasks.pending(id).length, 1);
        }
        if (cut === 'settlement') assert.equal(p.outcome, 'done');
        assert.equal(rows('SELECT * FROM runner_budget_receipts').length, +metered);
        assert.deepEqual(
          rows('SELECT input_tokens,output_tokens FROM runner_usage').map((x) => Object.values(x)),
          metered ? [[17, 3]] : [],
        );
        if (cut === 'correction') {
          const room = { channel: 'general', workspace: 'default', id };
          assert.equal(db.readMessages(room).at(-1).body, 'Correction: include zero');
          if (!pass) {
            // Simulate a delayed observer, not a replay of the provider call.
            for (let n = 0; n < 2; n++) tasks.finish(p.run, 'done', 'Late defect: zero rejected');
            const act = async (auth, action, extra = {}) =>
              await tasks.command(
                {
                  ...room,
                  action,
                  op: action,
                  revision: tasks.task(id).revision,
                  owner_uid: tasks.task(id).uid,
                  generation: tasks.grant(id)?.generation,
                  ...extra,
                },
                auth,
              );
            const two = { boundAgent: 'worker2' };
            await assert.rejects(async () => await act(two, 'accept'), /outstanding/);
            assert.throws(() => db.claim({ owner: 'worker2', target: 'other', paths: ['src'], force: true }), /Protected/);
            await act({ localOwner: true }, 'reconcile', { run: p.run, confirm: true, note: 'Dead child, inspected clean repo' });
            await act(two, 'accept');
            await act(two, 'claim');
            tasks.finish(p.run, 'done', 'stale success');
          }
          assert.equal(tasks.task(id).owner, 'worker2');
          assert.ok(tasks.grant(id).generation > p.generation);
          assert.equal(tasks.task(id).status, 'accepted');
          assert.ok(tasks.task(id).risks);
          assert.equal(rows("SELECT * FROM task_events WHERE action='late evidence' AND note LIKE 'Late defect%'").length, 1);
        }
      } finally {
        db.close();
      }
    }
    assert.equal(fs.existsSync(path.join(cwd, 'sends')) ? Number(fs.readFileSync(path.join(cwd, 'sends'))) : 0, +sent);
  });
}
