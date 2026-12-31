// Invoked only via fork by the isolated audit. No PID is accepted from outside.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { runnerRoom, until } from '../helpers/runner-room.mjs';

assert.ok(process.send && path.basename(process.cwd()).startsWith('hub-cut-'));
const [cut] = process.argv.slice(2);
const kill = () => {
  fs.writeFileSync('checkpoint', cut);
  process.kill(process.pid, 'SIGKILL');
};
let requests = 0;
const provider = http.createServer(async (req, res) => {
  for await (const _chunk of req) {
    /* drain */
  }
  fs.writeFileSync('sends', String(++requests));
  if (cut === 'dispatch') kill();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'response',
      choices: [{ message: { content: 'Check boundary' } }],
      usage: { prompt_tokens: 17, completion_tokens: 3 },
    }),
  );
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const r = await runnerRoom(6, false, `http://127.0.0.1:${provider.address().port}/v1`);
const {
  db,
  runtime: { tasks },
} = r.hub;
assert.ok(db.dbPath.startsWith(process.cwd() + path.sep));
fs.writeFileSync('location', db.dbPath);
const room = { workspace: 'default', channel: 'general' };
db.ensureChannel(room.channel);
const cwd = path.join(r.root, 'repo');
fs.mkdirSync(cwd);
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git('init', '-q');
git('config', 'user.name', 'Test');
git('config', 'user.email', 'test@example.invalid');
git('commit', '--allow-empty', '-qm', 'baseline');
db.updateWorkspace('default', { cwd });
r.runner.updateAgent('worker1', { cwd });
const owner = { localOwner: true },
  worker = { boundAgent: 'worker1', tokenId: db.createParticipantToken({ agent_id: 'worker1' }).record.id };
const { id } = await tasks.command(
  {
    ...room,
    action: 'offer',
    op: 'offer',
    result: 'Check',
    criteria: 'Check zero',
    base: git('rev-parse', 'HEAD'),
    paths: ['src'],
  },
  owner,
);
const act = async (auth, action, extra = {}) => {
  const t = tasks.task(id);
  return await tasks.command(
    {
      ...room,
      id,
      op: action,
      action,
      revision: t.revision,
      owner_uid: t.uid,
      generation: tasks.grant(id)?.generation,
      ...extra,
    },
    auth,
  );
};
await act(worker, 'accept');
await act(worker, 'claim');
db.db.function('cut_here', kill);
const trigger = (clause) => db.db.exec(`CREATE TEMP TRIGGER hard_cut AFTER INSERT ON ${clause} BEGIN SELECT cut_here(); END`);
if (cut === 'transaction') trigger("task_events WHEN NEW.action='start'");
if (cut === 'enqueue') r.runner.enqueueTask = kill;
if (cut === 'publication') trigger("task_events WHEN NEW.action='done'");
if (cut === 'settlement') trigger('runner_budget_receipts');
if (cut === 'correction')
  r.runner.onAfterTurn = async () => {
    db.revokeParticipantToken(worker.tokenId);
    r.hub.runtime.postAndBroadcast({
      sender: 'human',
      channel: 'general',
      body: 'Correction: include zero',
      to: ['worker2'],
      wake: false,
      meta: { actor: 'human', intent: 'finding' },
    });
    await act(owner, 'supersede', { target: 'worker2', result: 'Include zero' });
    kill();
  };
await act(worker, 'start');
await until(() => false);
