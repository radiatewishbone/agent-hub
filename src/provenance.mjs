import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ROOT_DIR, VERSION } from './config.mjs';
import { ACCOUNTING_VERSION } from './runners/telemetry.mjs';

function fingerprint(root) {
  const hash = createHash('sha256');
  const files = fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter((f) => /\.(mjs|js|css|html)$/.test(f));
  for (const file of ['cli.mjs', 'package.json', ...files.sort().map((f) => `src/${f}`)]) {
    hash
      .update(file)
      .update('\0')
      .update(fs.readFileSync(path.join(root, file)))
      .update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

function revision(root) {
  // Worktrees, unpacked sources and release archives, without launching Git.
  try {
    let git = path.join(root, '.git');
    if (!fs.statSync(git).isDirectory())
      git = path.resolve(
        root,
        fs
          .readFileSync(git, 'utf8')
          .trim()
          .replace(/^gitdir: /, ''),
      );
    const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
    if (/^[a-f0-9]{40}$/.test(head)) return head;
    if (!/^ref: refs\/heads\/[\w/-]+$/.test(head)) return null;
    const common = fs.existsSync(path.join(git, 'commondir'))
      ? path.resolve(git, fs.readFileSync(path.join(git, 'commondir'), 'utf8').trim())
      : git;
    const ref = head.slice(5);
    const loose = path.join(common, ref);
    if (!fs.existsSync(loose)) {
      const packed = fs.readFileSync(path.join(common, 'packed-refs'), 'utf8');
      return packed.split(/\r?\n/).find((line) => /^[a-f0-9]{40} /.test(line) && line.slice(41) === ref)?.slice(0, 40) ?? null;
    }
    const value = fs.readFileSync(loose, 'utf8').trim();
    return /^[a-f0-9]{40}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function pinRuntime(root = ROOT_DIR) {
  let build;
  try {
    build = fingerprint(root);
  } catch {
    build = null;
  }
  const loaded = {
    server: VERSION,
    revision: revision(root),
    build,
    cli: process.argv[1]?.endsWith('cli.mjs') ? VERSION : null,
    desktop: /^\d+\.\d+\.\d+$/.test(process.env.AGENT_HUB_DESKTOP_VERSION || '') ? process.env.AGENT_HUB_DESKTOP_VERSION : null,
    accounting: ACCOUNTING_VERSION,
    transcript: 1,
  };
  return (started, assets, check = false) => {
    const runtime = { ...loaded, started, assets };
    if (check) {
      try {
        runtime.disk = fingerprint(root);
      } catch {
        runtime.disk = null;
      }
      runtime.diverged = runtime.disk && build ? build !== runtime.disk : null;
    }
    return runtime;
  };
}
export const loadedRuntime = pinRuntime();
