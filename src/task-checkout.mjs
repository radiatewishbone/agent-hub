// Git reads finish before the SQLite transaction. The writer checks the
// original room, grant generation and checkout paths again before acting.
import { realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import { execGit } from './git.mjs';
import { statusError } from './db.mjs';

export async function readGit(cwd, ...args) {
  // Inspect only the named checkout. An inherited repository, index or
  // per-user filter must not change what counts as clean for a task.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = await execGit(['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], cwd, {
    timeout: 2500,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'buffer',
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_ATTR_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_ALLOW_PROTOCOL: '',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (!result.ok) throw statusError(409, 'Git evidence unavailable or too large');
  return result.stdout;
}

async function checkout(cwd) {
  if (!cwd) return null;
  try {
    const [identity, files, config] = await Promise.all([
      readGit(
        cwd,
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-common-dir',
        'HEAD',
        '--symbolic-full-name',
        'HEAD',
      ),
      readGit(cwd, 'ls-files', '--stage', '-v', '-z', '--', ':/'),
      readGit(cwd, 'config', '-z', '--includes', '--name-only', '--list'),
    ]);
    const [root, common, head, ref, extra] = new TextDecoder('utf-8', { fatal: true }).decode(identity).trimEnd().split('\n');
    if (extra != null || realpathSync.native(root) !== realpathSync.native(cwd) || !ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
      return null;
    // An ordinary clean status cannot certify a partial index, a nested
    // checkout or content transformed by repository-specific filters.
    if (
      files
        .toString()
        .split('\0')
        .some((row) => row && (!row.startsWith('H ') || row.startsWith('H 160000')))
    )
      return null;
    if (
      config
        .toString()
        .split('\0')
        .some((key) => /^filter\..*\.(?:clean|smudge|process)$/i.test(key))
    )
      return null;
    const status = await readGit(cwd, 'status', '--porcelain', '--untracked-files=all');
    return { root: realpathSync.native(root), common: realpathSync.native(common), head, ref, dirty: status.length > 0 };
  } catch {
    return null;
  }
}

export async function inspectCheckouts(dirs) {
  const states = new Map();
  for (const dir of new Set(dirs)) states.set(dir, await checkout(dir));
  return states;
}
