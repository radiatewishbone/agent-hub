// The stdio launcher makes the child a POSIX process-group leader. Probe only
// this launch, only in the original writer. Never reconstruct a PID on reopen.
import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath } from './workspace.mjs';

export function groupGone(pid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
  } catch (err) {
    return err.code === 'ESRCH';
  }
  return false;
}

export function commonGitDir(root) {
  let dir = root;
  if (!dir) return '';
  try {
    dir = canonicalPath(dir);
    while (dir !== path.dirname(dir)) {
      const dot = path.join(dir, '.git');
      const stat = fs.statSync(dot, { throwIfNoEntry: false });
      if (stat?.isDirectory()) return fs.realpathSync.native(dot);
      if (stat?.isFile() && stat.size < 4096) {
        const ref = fs
          .readFileSync(dot, 'utf8')
          .trim()
          .match(/^gitdir: (.+)$/);
        if (!ref) return '';
        const wt = path.resolve(dir, ref[1]);
        const common = path.join(wt, 'commondir');
        return fs.realpathSync.native(
          fs.statSync(common, { throwIfNoEntry: false })?.size < 4096 ? path.resolve(wt, fs.readFileSync(common, 'utf8').trim()) : wt,
        );
      }
      dir = path.dirname(dir);
    }
  } catch {
    /* unknown root; still enforce workspace isolation */
  }
  return '';
}

export function resources(db, dirs) {
  return [...new Set(dirs.filter(Boolean))].map((dir) => {
    const root = canonicalPath(dir);
    return { root, repo: canonicalPath(db.taskRepo?.('', root) ?? commonGitDir(root)) };
  });
}

// An empty list with no folder is valid for a remote turn. Damaged evidence
// cannot establish which extra folders were used, so protect all workspaces.
export function recoveredEffects(db, row) {
  const primary = resources(db, [row.folder]);
  let saved;
  try {
    saved = JSON.parse(row.resources);
  } catch { /* keep the raw record for offline inspection */ }
  const valid = Array.isArray(saved) && (!primary.length || saved.length > 0) &&
    saved.every(r => typeof r?.root === 'string' && path.isAbsolute(r.root) &&
      typeof r.repo === 'string' && !r.root.includes('\0') && !r.repo.includes('\0'));
  return {
    resources: valid ? [...saved.map(r => ({ root: canonicalPath(r.root), repo: canonicalPath(r.repo) })), ...primary] : primary,
    incomplete: !valid,
    effects: valid && row.effects === 1,
  };
}

// Parent/child folders as well as aliases and linked Git checkouts conflict.
export function conflicts(held, requested) {
  return held.some((a) =>
    requested.some(
      (b) =>
        (a.repo && a.repo === b.repo) ||
        (a.root &&
          b.root &&
          (a.root === b.root || a.root.startsWith(path.join(b.root, path.sep)) || b.root.startsWith(path.join(a.root, path.sep)))),
    ),
  );
}
