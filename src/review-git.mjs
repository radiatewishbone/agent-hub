// Protected tasks are for trusted local repositories. Never load
// project modules, checkout files, run package scripts or accept command text.
import { inspectCheckouts, readGit as git } from './task-checkout.mjs';
import { createHash } from 'node:crypto';
import { pathMatchesLeasePattern, statusError } from './db.mjs';
import { looksLikeSecret } from './public/assets/redact.js';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function ensure(ok, message = 'Review evidence changed; refresh and inspect', status = 409) {
  if (!ok) throw statusError(status, message);
}
function tree(cwd, states) {
  const s = states.get(cwd);
  ensure(s && !s.dirty && s.ref.startsWith('refs/heads/'), 'Need a clean named checkout at the project root');
  return { root: s.root, repo: s.common, head: s.head, branch: s.ref.slice('refs/heads/'.length) };
}
export function project(cwd, base, states) {
  const p = tree(cwd, states);
  ensure(p.head === base, 'Project must be at the requested base');
  return p;
}
export async function snapshot(cwd, p, t, candidate, states) {
  const main = tree(cwd, states);
  ensure(main.root === p.root && main.repo === p.repo && main.branch === p.branch, 'Target changed');
  ensure(
    typeof candidate === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate) && candidate !== t.base,
    'Name the full candidate commit',
  );
  const linked = main.head !== candidate;
  ensure(!linked || main.head === t.base, 'Target moved since assignment');
  const sources = (await git(main.root, 'worktree', 'list', '--porcelain', '-z'))
    .toString()
    .split('\0\0')
    .filter((s) => s.split('\0').includes(`HEAD ${candidate}`));
  ensure(sources.length === 1, 'Need exactly one checkout at the candidate');
  const location = sources[0].split('\0')[0].slice(9);
  const source = tree(location, states.has(location) ? states : await inspectCheckouts([location]));
  ensure(source.repo === p.repo && source.head === candidate && (linked || source.root === main.root), 'Wrong checkout');
  await git(p.root, 'merge-base', '--is-ancestor', t.base, candidate);
  const raw = await git(
    p.root,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    '-z',
    t.base,
    candidate,
    '--',
  );
  const changed = raw.toString().split('\0').slice(0, -1).sort();
  ensure(
    changed.length &&
      changed.length <= 64 &&
      changed.every(
        (file) =>
          file.length <= 256 &&
          /^[\w./@+-]+$/.test(file) &&
          !looksLikeSecret(file) &&
          t.paths.some((pattern) => pathMatchesLeasePattern(file, pattern)),
      ),
    'Empty, unsupported or out-of-scope patch',
  );
  return { checkout: source.head, source: source.root, sourceBranch: source.branch, target: main.head, linked, changed };
}
export const checks = ['patch-space-v1', 'json-syntax-v1'];
// Each check gets a fresh in-memory fixture from immutable Git objects. No
// writes or external side effects to replay if the surrounding transaction dies.
async function run(id, cwd, m) {
  if (id === checks[0]) {
    const diff = await git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', m.base, m.candidate, '--');
    const lines = diff.toString().split('\n');
    if (lines.some((l) => l.startsWith('Binary files '))) return ['skipped', 'binary diff unsupported'];
    const count = lines.filter((l) => l.startsWith('+') && /[ \t]\r?$/.test(l)).length;
    return [count ? 'failed' : 'passed', `${count} added lines with trailing space`];
  }
  ensure(id === checks[1]);
  const files = m.changed.filter((file) => file.endsWith('.json'));
  if (!files.length) return ['skipped', 'no changed JSON'];
  for (const file of files) {
    const blob = await git(cwd, 'cat-file', 'blob', `${m.candidate}:${file}`);
    try {
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob));
    } catch {
      return ['failed', 'invalid UTF-8 or JSON'];
    }
  }
  return ['passed', `${files.length} JSON documents parsed`];
}
export async function verify(cwd, m, artifact) {
  return Promise.all(
    m.checks.map(async (id) => {
      const started = Date.now();
      let result;
      try {
        result = await run(id, cwd, m);
      } catch {
        result = ['uncertain', 'unable to read fixture'];
      }
      return {
        id,
        artifact,
        candidate: m.candidate,
        provenance: 'local-object-v1',
        environment: `${process.platform}/${process.arch} ${process.version}`,
        started,
        ended: Date.now(),
        outcome: result[0],
        summary: result[1],
        output_digest: digest(result),
      };
    }),
  );
}
