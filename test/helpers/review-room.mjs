import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runnerRoom } from './runner-room.mjs';

export const room = { channel: 'general', workspace: 'default' };
export const owner = { localOwner: true };
export const operations = (candidate) => ({
  candidate,
  check_id: 'Import a malformed record',
  environment: 'Disposable fixture',
  observed: 'Rejected invalid record and preserved attribution',
  outcome: 'passed',
});
export async function reviewLab({ linked = false, protectedTask = true, endpoint = null } = {}) {
  // The fake runner normally has an empty PATH. Linked checkouts need Git.
  const gitDir = linked
    ? path.dirname(
        execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' })
          .trim()
          .split(/\r?\n/)[0],
      )
    : null;
  const r = await runnerRoom(6, false, endpoint, { gitDir });
  const {
    db,
    runtime: { tasks },
  } = r.hub;
  db.ensureChannel('general');
  const cwd = r.root + '/project',
    source = linked ? r.root + '/branch' : cwd;
  fs.mkdirSync(cwd);
  db.updateWorkspace('default', { cwd });
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  if (linked) git('worktree', 'add', '-qb', 'patch', source);
  const commit = (content = '{}', file = 'example.json') => {
    fs.writeFileSync(source + '/' + file, content);
    git('-C', source, 'add', file);
    git('-C', source, 'commit', '-qm', 'change');
    return git('-C', source, 'rev-parse', 'HEAD');
  };
  const issue = (boundAgent) => {
    const { record, token } = db.createParticipantToken({ agent_id: boundAgent });
    return { boundAgent, tokenId: record.id, token };
  };
  const author = await issue('worker1'),
    reviewer = await issue('reviewer');
  const { id } = await tasks.command(
    {
      ...room,
      action: 'offer',
      op: 'offer',
      target: 'worker1',
      result: 'Validate import evidence',
      criteria: 'Reject malformed records; preserve attribution',
      paths: ['example.json'],
      base,
      review: protectedTask,
      reviewer: 'reviewer',
      checks: ['patch-space-v1', 'json-syntax-v1'],
    },
    owner,
  );
  async function read(evidence, summary = false) {
    return (await tasks.readWithEvidence({ ...room, id, evidence, summary }, owner)).task;
  }
  function request(action, extra = {}) {
    const t = tasks.task(id);
    return {
      ...room,
      id,
      revision: t.revision,
      owner_uid: t.uid,
      generation: tasks.grant(id)?.generation,
      artifact: t.artifact,
      evidence_seq: db.db.prepare('SELECT changed FROM tasks WHERE id=?').get(id).changed,
      action,
      op: randomUUID(),
      ...extra,
    };
  }
  async function act(actor, action, extra = {}) {
    return await tasks.command(request(action, extra), actor);
  }
  await act(author, 'accept');
  await act(author, 'claim');
  const submit = async (candidate) => await act(author, 'submit', { candidate, note: `Submitted ${candidate}` });
  async function inspect(inspected) {
    await act(reviewer, 'review-accept');
    await act(reviewer, 'review-inspect', { inspected, note: 'Compared changed records' });
  }
  async function pass(inspected) {
    await inspect(inspected);
    await act(reviewer, 'verdict', { inspected, verdict: 'PASS', note: 'Static check only' });
    await act(owner, 'verify');
  }
  return {
    ...r,
    db,
    tasks,
    author,
    reviewer,
    id,
    base,
    cwd,
    source,
    git,
    commit,
    issue,
    request,
    read,
    act,
    submit,
    inspect,
    pass,
  };
}
