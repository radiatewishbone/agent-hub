import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubDB } from '../src/db.mjs';
import { Tasks } from '../src/tasks.mjs';

function project(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lab-git-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'repo'),
    file = path.join(dir, 'room.sqlite');
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  return { dir, cwd, file, git, base: git('rev-parse', 'HEAD') };
}
async function accepted(db, Ledger, { base, cwd }) {
  db.updateWorkspace('default', { cwd });
  db.ensureChannel('general');
  db.upsertAgent({ id: 'participant', role: 'agent', status: 'online' });
  db.createParticipantToken({ agent_id: 'participant' });
  const tasks = new Ledger({ db });
  const room = { workspace: 'default', channel: 'general' };
  const { id } = await tasks.command(
    { ...room, op: 'offer', action: 'offer', result: 'Check', criteria: 'Clean', paths: ['file'], base },
    { localOwner: true },
  );
  const worker = { boundAgent: 'participant' };
  await tasks.command({ ...room, id, op: 'accept', action: 'accept', owner_uid: null, revision: 1 }, worker);
  return [{ ...room, id, op: 'claim', action: 'claim', owner_uid: tasks.task(id).uid, revision: 2 }, worker];
}

for (const cut of ['reserved', 'committed'])
  test(`interrupt ${cut}: linked tree and grant stay fenced across two opens`, async (t) => {
    const p = project(t),
      { dir, file, cwd, git, base } = p;
    const linked = path.join(dir, 'linked');
    git('worktree', 'add', '-q', '--detach', linked, base);
    const db = new HubDB(file),
      claim = await accepted(db, Tasks, p);
    db.close();
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {HubDB} from './src/db.mjs';
    import {execFileSync} from 'node:child_process';
    const [file,cwd,cut]=process.argv.slice(1);
    await new HubDB(file).withTaskIntegration('default',cwd,guard=>{
      guard();
      if(cut==='committed') execFileSync('git',['commit','-q','--allow-empty','-m','effect'],{cwd});
      process.kill(process.pid,'SIGKILL');
    });`,
        file,
        cwd,
        cut,
      ],
      { timeout: 10000 },
    );
    assert.equal(child.signal, 'SIGKILL');
    assert.equal(git('rev-parse', 'HEAD') === base, cut === 'reserved');
    for (let pass = 0; pass < 2; pass++) {
      const reopened = new HubDB(file);
      try {
        assert.equal(reopened.db.prepare('pragma integrity_check').get().integrity_check, 'ok');
        assert.equal(reopened.db.prepare('select count(*) n from task_integrations').get().n, 1);
        await assert.rejects(
          reopened.withTaskIntegration('other', linked, () => assert.fail()),
          /interrupted/,
        );
        await assert.rejects(async () => await new Tasks({ db: reopened }).command(...claim), /interrupted/);
      } finally {
        reopened.close();
      }
    }
  });
