import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { groupGone } from '../src/runners/effects.mjs';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexAppServerSession } from '../src/runners/adapters/codex-app-server.mjs';
import { seatLab, until } from './helpers/seat-lab.mjs';

// Both executables write their own markers. The helper closes every pipe and
// waits for an explicit release, not the hub's idea of a completed turn.
const provider = `
const fs=require('node:fs'), id=process.argv[2];
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const q=JSON.parse(line); if(q.id===undefined)return;
  let result={};
  if(q.method==='thread/start')result.thread={id:'thread-'+id};
  if(q.method==='turn/start'){
    fs.appendFileSync('starts',id);
    if(id==='a' && process.argv[3]==='helper'){
      require('node:child_process').spawn(process.execPath,['helper.cjs'],{stdio:'ignore'}).unref();
    }else result.turn={id:'turn-'+id,status:'completed'};
    if(id==='a')result.turn={id:'turn-a',status:'inProgress'};
  }
  console.log(JSON.stringify({id:q.id,result}));
});
process.stdin.on('end',()=>process.exit(0)); setTimeout(()=>process.exit(1),15000);
`;
for (const mode of ['normal', 'helper', 'crash', 'restart'])
  test(`parent exit: ${mode}`, { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'effects-')),
      other = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    const file = (name) => path.join(root, name);
    const touch = (name) => fs.writeFileSync(file(name), '');
    const starts = (dir) => (fs.existsSync(path.join(dir, 'starts')) ? fs.readFileSync(path.join(dir, 'starts'), 'utf8') : '');
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'commit', '--allow-empty', '-qm', 'fixture']);
    const linked = path.join(other, 'linked');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', linked]);
    fs.writeFileSync(file('provider.cjs'), provider);
    fs.writeFileSync(
      file('helper.cjs'),
      `
    const fs=require('node:fs'); fs.writeFileSync('ready','');
    setInterval(()=>{
      if(fs.existsSync('write'))fs.writeFileSync('late','');
      if(fs.existsSync('finish'))process.exit(0);
    },10);setTimeout(()=>process.exit(1),12000);
  `,
    );
    const factory = (_, o) =>
      new CodexAppServerSession({
        ...o,
        cwd: o.config.cwd,
        env: { HOME: root, TMPDIR: root },
        command: { file: process.execPath, prefixArgs: [file('provider.cjs'), o.config.id, mode === 'normal' ? 'alone' : 'helper'] },
      });
    let h = await seatLab(
      ['a', 'b', 'c'].map((id) => [id, 'codex', { cwd: id === 'c' ? other : root }]),
      { options: { runnerSessionFactory: factory } },
    );
    t.after(async () => {
      touch('finish');
      await h.close();
      await sleep(100);
      for (const dir of [root, other]) fs.rmSync(dir, { recursive: true, force: true });
    });
    h.say('a');
    await until(() => starts(root) === 'a' && (mode === 'normal' || fs.existsSync(file('ready'))));
    const run = h.runs('a')[0].id,
      a = h.runner.agents.get('a').session;
    h.say('b');
    if (mode === 'crash')
      a.child.kill('SIGTERM'); // fixture parent only
    else h.runner.deleteAgent('a');
    await until(() => a.exited);
    if (mode !== 'normal') {
      touch('write');
      await until(() => fs.existsSync(file('late')));
      assert.ok(h.runner.hasAttempt(run));
      assert.equal(starts(root), 'a');
      assert.throws(() => h.db.guardRunnerEffects(root, null, true), /effect/i);
      assert.throws(() => h.db.guardRunnerEffects(linked, null, true), /effect/i);
      assert.throws(() => h.db.guardRunnerEffects(linked, null), /effect/i);
      await assert.rejects(h.runner.assertFolderIdle(linked), /effect/i);
      assert.doesNotThrow(() => h.db.guardRunnerEffects(other, null, true));
      assert.ok(h.runner.execution().shutdown.find((x) => x.run === run)?.effects);
      assert.equal(h.runner.execution().waiting.find((x) => x.agent_id === 'b').reason, 'workspace effects');
      assert.equal(h.runner.execution().slots.find((x) => x.provider === 'codex').occupied, 0);
      if (mode === 'restart') {
        await h.close({ keep: true });
        h = await seatLab([], { dir: h.root, options: { runnerSessionFactory: factory } });
        assert.ok(h.runner.hasAttempt(run));
        assert.throws(() => h.db.guardRunnerEffects(root, null, true), /effect/i);
        h.say('b', 'fresh');
      }
      h.say('c');
      await until(() => starts(other) === 'c', 'unrelated start');
      assert.equal(starts(root), 'a');
      touch('finish');
      if (mode === 'restart') {
        await until(() => groupGone(a.processGroup), 'original test group gone');
        await sleep(350);
        assert.equal(starts(root), 'a');
        assert.ok(h.runner.hasAttempt(run));
        const original = h.root,
          dbPath = path.relative(original, h.db.dbPath);
        await h.close({ keep: true });
        t.after(() => fs.rmSync(original, { recursive: true, force: true }));
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'stopped-'));
        fs.cpSync(path.join(original, 'room'), path.join(copy, 'room'), { recursive: true });
        const db = new DatabaseSync(path.join(copy, dbPath));
        try {
          const row = db.prepare('SELECT * FROM runner_open_turns JOIN runner_effects USING(run) WHERE run=?').get(run);
          assert.equal(row.effects, 1);
          assert.equal(JSON.parse(row.resources)[0].repo, fs.realpathSync(file('.git')));
          db.exec('BEGIN IMMEDIATE');
          const drop = db.prepare(
            'DELETE FROM runner_open_turns WHERE run=? AND agent=? AND provider=? AND folder=? AND run IN (SELECT run FROM runner_effects WHERE resources=? AND effects=1)',
          );
          assert.equal(drop.run(run, 'a', 'codex', row.folder, '[]').changes, 0);
          assert.equal(drop.run(run, 'a', 'codex', row.folder, row.resources).changes, 1);
          assert.equal(db.prepare('SELECT count(*) n FROM runner_effects WHERE run=?').get(run).n, 0);
          db.exec('COMMIT');
          assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        } finally {
          db.close();
        }
        h = await seatLab([], { dir: copy, options: { runnerSessionFactory: factory } });
        await sleep(100);
        assert.equal(starts(root), 'a');
        h.say('b', 'explicit new authorization');
      }
    }
    await until(() => starts(root) === 'ab', 'one eligible start');
    await h.idle();
    assert.equal(starts(root), 'ab');
    assert.ok(!h.runner.hasAttempt(run));
    assert.doesNotThrow(() => h.db.guardRunnerEffects(root, null, true));
  });

for (const edit of ['cancel', 'remove', 'reorder', 'steer', 'folder']) {
  test(`a queue ${edit} rechecks the newly eligible folder without another message`, async t => {
    const h = await seatLab(['a', 'b']);
    t.after(h.close);
    const held = fs.mkdtempSync(path.join(h.root, 'held-'));
    const free = fs.mkdtempSync(path.join(h.root, 'free-'));
    h.runner.stopping.add({ agent:'b', run:'prior', provider:'codex', effects:1, resources:[{root:held}] });
    h.say('a', 'waiting on previous work', { meta:{ overrides:{ cwd:held } } });
    if (edit !== 'folder') h.say('a', 'can proceed', { meta:{ overrides:{ cwd:free } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.turns.length, 0);
    const [first, next] = h.runner.listQueue('a');
    if (edit === 'cancel') assert.equal(await h.runner.cancelRun(first.run_id), true);
    if (edit === 'remove') h.runner.removeQueuedTurn('a', first.id);
    if (edit === 'reorder') h.runner.reorderQueue('a', [next.id]);
    if (edit === 'steer') h.runner.updateQueuedTurn('a', next.id, {mode:'steer'});
    if (edit === 'folder') h.runner.updateQueuedTurn('a', first.id, {overrides:{cwd:free}});
    await until(() => h.turns.length, 'newly eligible head', 2000);
    assert.equal(h.turns.length, 1);
    assert.ok(h.turns[0].text.includes(edit === 'folder' ? 'waiting on previous work' : 'can proceed'));
    assert.equal(h.runner.stopping.size, 1);
  });
}

test('channel worktree overrides select the same folder at admission and dispatch', async t => {
  const h = await seatLab(['a','b']);
  t.after(h.close);
  const held = fs.mkdtempSync(path.join(h.root, 'held-'));
  const free = fs.mkdtempSync(path.join(h.root, 'free-'));
  h.runner.updateAgent('a',{cwd:held});
  h.runner.stopping.add({agent:'b', run:'prior', provider:'codex', effects:1, resources:[{root:held}]});
  h.say('a','already waiting');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.turns.length,0);
  h.runner.setChannelOverrides('a','general',{worktreeCwd:free});
  await until(()=>h.turns.length, 'queued work in the channel worktree', 2500);
  await h.idle();
  h.say('a','next in channel');
  await until(()=>h.turns.length===2);
  assert.ok(h.turns.every(row=>row.id==='a'));
  assert.equal(h.runner.stopping.size,1);
});
