// Supervised background jobs & watchers (shell: false, protected-action guards, secret redaction).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { truncateUtf8Bytes } from '../git.mjs';
import { nowIso } from '../config.mjs';
import { buildChildEnv, killTree, resolveCommand } from './env.mjs';
import { protectedReason } from './protected.mjs';
import { looksLikeSecret, redactSecrets } from './schema.mjs';
import { worktreeEnv } from '../worktrees.mjs';

const VALID_POLICIES = new Set(['never', 'on-failure', 'always']);
const MAX_LOG_CHUNKS = 100;
const MAX_LOG_BYTES = 32 * 1024;
const MAX_CRASH_WINDOW_MS = 60_000;
const MAX_FAST_CRASHES = 5;

function trimLogs(logs, bytes = logs.reduce((n, l) => n + Buffer.byteLength(String(l.text || '')), 0)) {
  while (logs.length > MAX_LOG_CHUNKS || bytes > MAX_LOG_BYTES) {
    bytes -= Buffer.byteLength(String(logs.shift().text || ''));
  }
  return bytes;
}

function unconfirmed() {
  return Object.assign(new Error('Job exit is unconfirmed.'), { status: 409 });
}

export function normalizeJobConfig(input = {}, { defaultCwd = '' } = {}) {
  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) throw new Error('job name is required');
  if (looksLikeSecret(name)) throw new Error('job name looks like a secret');

  const command = String(input.command || '').trim();
  if (!command || command.length > 260 || /[\0\r\n]/.test(command)) throw new Error('job command must be a valid executable path or name');
  if (looksLikeSecret(command)) throw new Error('job command looks like a secret');

  const rawArgs = Array.isArray(input.args)
    ? input.args
    : typeof input.args === 'string' && input.args.trim()
      ? input.args.trim().split(/\s+/)
      : [];
  const args = rawArgs.map((a) => String(a ?? '')).slice(0, 32);
  for (const a of args) {
    if (a.length > 1000 || a.includes('\0')) throw new Error('invalid job argument');
    if (looksLikeSecret(a)) throw new Error('job args look like a secret; pass via environment instead');
  }

  const blocked = protectedReason('Bash', { command: [command, ...args].join(' ') });
  if (blocked) throw new Error(`job command refused (${blocked}): protected actions cannot run unattended`);

  const cwd = String(input.cwd ?? '').trim().slice(0, 500) || defaultCwd;
  if (cwd && /[\0\r\n]/.test(cwd)) throw new Error('invalid job working folder');
  if (cwd && !fs.existsSync(cwd)) throw new Error(`job working folder does not exist: ${cwd}`);

  const restart_policy = String(input.restart_policy || 'on-failure').trim();
  if (!VALID_POLICIES.has(restart_policy)) throw new Error("restart_policy must be 'never', 'on-failure', or 'always'");

  if (input.heavy !== undefined && typeof input.heavy !== 'boolean') throw new Error('heavy must be a boolean');
  const intervalRaw = Number(input.interval_sec ?? 0);
  const interval_sec = Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.min(Math.round(intervalRaw), 86400) : 0;
  return { name, command, args, cwd, restart_policy, interval_sec, heavy: input.heavy === true, auto_start: Boolean(input.auto_start) };
}

export class JobSupervisor {
  constructor(store, { defaultCwd = '', baseEnv = process.env, broadcast = () => {}, backoffBaseMs = 400 } = {}) {
    this.store = store;
    this.defaultCwd = defaultCwd;
    this.baseEnv = baseEnv;
    this.broadcast = broadcast;
    this.backoffBaseMs = Math.max(50, Number(backoffBaseMs) || 400);
    this.live = new Map();
    this.attempts = new Map();
    this.closed = false;
  }

  startAutoJobs() {
    if (this.closed) return;
    for (const job of this.store.listJobs()) {
      if (job.auto_start && job.status !== 'running' && job.status !== 'unconfirmed') {
        try { this.startJob(job.id); } catch { /* recorded on job */ }
      }
    }
  }

  listJobs(includeWatch = false) {
    const jobs = this.store.listJobs();
    return includeWatch ? jobs.map(job => ({ ...job, attempt: this.attempts.get(job.id)?.id })) : jobs;
  }

  getJobLogs(id, includeWatch = false) {
    const job = this.store.getJob(id);
    if (!job) return null;
    const rt = this.live.get(id);
    const logs = rt ? rt.logs.slice() : this.store.getJobLogs(id);
    if (!rt) trimLogs(logs);
    const run = includeWatch ? this.attempts.get(id) : null;
    const snapshot = { id: job.id, name: job.name, status: job.status, logs };
    return run ? { ...snapshot, attempt: run.id, version: run.version,
      last_exit_code: job.last_exit_code, auto_start: job.auto_start } : snapshot;
  }

  watchJob(id, attempt, version, waitMs, res) {
    const run = this.attempts.get(id);
    if (!run || run.id !== attempt) throw Object.assign(new Error('Job attempt changed.'), { status: 409 });
    if (run.listeners.size >= 16) throw Object.assign(new Error('Too many job watches.'), { status: 429 });
    if (!Number.isSafeInteger(version) || version < 0 || version > run.version || !Number.isInteger(waitMs) || waitMs < 1 || waitMs > 30000) {
      throw Object.assign(new Error('Invalid job watch.'), { status: 400 });
    }
    return new Promise(resolve => {
      let batch;
      const finish = kind => {
        clearTimeout(deadline);
        clearTimeout(batch);
        res.off('close', cancel);
        run.listeners.delete(change);
        resolve({ kind, version: run.version });
      };
      const cancel = () => finish('cancelled');
      const change = kind => {
        if (kind === 'output') batch ??= setTimeout(() => finish(kind), 250);
        else finish(kind);
      };
      const deadline = setTimeout(() => finish('timeout'), waitMs);
      res.once('close', cancel);
      run.listeners.add(change);
      // Exit wins over a queued output notice, including between snapshot and subscription.
      if (res.destroyed || this.closed) cancel();
      else if (this.store.getJob(id)?.status !== 'running') finish('state');
      else if (run.version !== version) change('output');
    });
  }

  createJob(input, { createdBy = 'owner', start = false } = {}) {
    const norm = normalizeJobConfig(input, { defaultCwd: this.defaultCwd });
    const job = this.store.createJob({ ...norm, created_by: createdBy });
    this.broadcast('job_updated', { job });
    return start || norm.auto_start ? this.startJob(job.id) : job;
  }

  startJob(id) {
    if (this.closed) throw new Error('hub is shutting down');
    const job = this.store.getJob(id);
    if (!job) return null;
    let rt = this.live.get(id);
    if (rt?.stopping || job.status === 'unconfirmed') throw unconfirmed();
    if (rt?.child) return job;
    if (job.status === 'running' || job.status === 'interrupted') throw unconfirmed();
    if (rt) this.#clearTimer(rt);
    const logs = rt ? rt.logs : this.store.getJobLogs(id);
    const bytes = trimLogs(logs);
    rt = { child: null, timer: null, stopping: false, crashTimes: rt?.crashTimes || [], logs, bytes };
    this.live.set(id, rt);
    this.#spawn(job, rt);
    return this.store.getJob(id);
  }

  stopJob(id) { return this.#stop(id, 'stop'); }
  restartJob(id) { return this.#stop(id, 'restart'); }
  deleteJob(id) { return this.#stop(id, 'delete'); }

  confirmExit(id, { verified, revision } = {}) {
    if (this.closed || this.live.has(id) || verified !== true || typeof revision !== 'string'
        || !this.store.confirmJobExit(id, revision)) throw unconfirmed();
    const job = this.store.getJob(id);
    this.broadcast('job_updated', { job }, true);
    return job;
  }

  async #stop(id, action) {
    const job = this.store.getJob(id);
    if (!job) return action === 'delete' ? false : null;
    const rt = this.live.get(id);
    if (rt?.stopping) {
      if (action !== 'stop') throw unconfirmed();
      rt.restart = false;
      if (rt.wait) return rt.wait;
      if (this.closed) {
        this.#flushLogs(id, rt);
        throw unconfirmed();
      }
    } else if (job.status === 'unconfirmed' || job.status === 'interrupted' || (!rt?.child && job.status === 'running')) throw unconfirmed();

    if (rt) {
      rt.stopping = true;
      rt.restart = action === 'restart';
      this.#clearTimer(rt);
      if (rt.child) {
        const child = rt.child;
        rt.wait = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            child.off('close', done);
            rt.wait = null;
            this.#flushLogs(id, rt);
            this.#setState(id, { status: 'unconfirmed' }); // With its PID, so that the next start can see whether it is gone.
            reject(unconfirmed());
          }, 2500);
          const done = () => { clearTimeout(timeout); resolve(this.store.getJob(id)); };
          child.once('close', done);
        });
        if (child.pid) killTree(child, { graceMs: 1500 });
        const stopped = await rt.wait;
        if (this.live.get(id) !== rt) throw unconfirmed();
        this.live.delete(id);
        if (action === 'restart' && !rt.restart) throw Object.assign(new Error('Restart cancelled by Stop.'), { status: 409 });
        if (action === 'stop') return stopped;
      } else {
        this.live.delete(id);
        this.#setState(id, { status: 'stopped', pid: null, last_stopped_at: nowIso() });
      }
    }
    if (action === 'restart') return this.startJob(id);
    if (action === 'stop') return this.store.getJob(id);
    this.attempts.delete(id);
    const ok = this.store.deleteJob(id);
    if (ok) this.broadcast('job_updated', { id, deleted: true });
    return ok;
  }

  async close() {
    this.closed = true;
    for (const run of this.attempts.values()) for (const notify of run.listeners) notify('cancelled');
    await Promise.all([...this.live.keys()].map((id) => this.stopJob(id).catch(() => {})));
    this.live.clear();
  }

  #clearTimer(rt) {
    if (rt.timer) { clearTimeout(rt.timer); rt.timer = null; }
  }

  #setState(id, patch) {
    const job = this.store.updateJob(id, patch);
    if (job.status !== 'running') {
      for (const notify of this.attempts.get(id)?.listeners || []) notify('state');
    }
    this.broadcast('job_updated', { job });
    return job;
  }

  #scheduleRespawn(id, rt, delayMs, bumpRestart = false) {
    rt.timer = setTimeout(() => {
      rt.timer = null;
      if (this.closed || rt.stopping || this.live.get(id) !== rt) return;
      const fresh = this.store.getJob(id);
      if (!fresh) return;
      this.#spawn(fresh, rt, bumpRestart);
    }, delayMs);
    rt.timer.unref?.();
  }

  #appendLog(id, rt, stream, rawText) {
    const { text, byteLength } = truncateUtf8Bytes(redactSecrets(String(rawText || '')), 4096);
    if (!text) return;
    const entry = { at: nowIso(), stream, text };
    rt.logs.push(entry);
    rt.bytes = trimLogs(rt.logs, rt.bytes + byteLength);
    const run = this.attempts.get(id);
    run.version++;
    for (const notify of run.listeners) notify('output');
  }

  #flushLogs(id, rt) {
    if (this.live.get(id) !== rt) return;
    try { this.store.updateJob(id, { logs_json: JSON.stringify(rt.logs) }); } catch { /* deleted/closed */ }
  }

  #spawn(job, rt, bumpRestart = false) {
    if (this.closed || rt.stopping) return;
    if (!this.store.beginJob(job.id)) {
      this.live.delete(job.id);
      this.broadcast('job_updated', { job: this.store.getJob(job.id) });
      return;
    }
    if (bumpRestart) this.store.updateJob(job.id, { restart_count: (job.restart_count || 0) + 1 });
    // Scheduled retries reuse both the job ID and runtime. Keep the last attempt through the final read.
    this.attempts.set(job.id, { id: randomUUID(), version: 0, listeners: new Set() });
    let child;
    try {
      const resolved = resolveCommand(job.command, { env: this.baseEnv });
      const file = resolved ? resolved.file : job.command;
      const spawnArgs = resolved ? [...resolved.prefixArgs, ...(job.args || [])] : job.args || [];
      const cwd = job.cwd || this.defaultCwd || process.cwd();
      child = spawn(file, spawnArgs, {
        cwd,
        env: buildChildEnv(worktreeEnv(cwd, this.baseEnv), this.baseEnv),
        shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.#appendLog(job.id, rt, 'system', `Failed to start: ${err.message}`);
      this.#flushLogs(job.id, rt);
      this.live.delete(job.id);
      this.#setState(job.id, { status: 'failed', pid: null, last_exit_code: null, last_stopped_at: nowIso() });
      return;
    }

    rt.child = child;
    this.#setState(job.id, { pid: child.pid ?? null });

    const current = () => this.live.get(job.id) === rt && rt.child === child;
    const onFinish = (code) => {
      if (!current()) return;
      rt.child = null;
      const exitCode = Number.isInteger(code) && code >= 0 ? code : null;
      this.#flushLogs(job.id, rt);
      if (rt.stopping) {
        // Keep controls fenced until the waiting operation commits. After timeout only close can release it.
        if (!rt.wait) this.live.delete(job.id);
        return this.#setState(job.id, { status: 'stopped', pid: null, last_exit_code: exitCode, last_stopped_at: nowIso() });
      }

      const latest = this.store.getJob(job.id);
      if (!latest) return;
      const baseStop = { pid: null, last_exit_code: exitCode, last_stopped_at: nowIso() };

      if (latest.interval_sec > 0) {
        this.#setState(job.id, { ...baseStop, status: 'scheduled' });
        return this.#scheduleRespawn(job.id, rt, latest.interval_sec * 1000, true);
      }

      if (!(latest.restart_policy === 'always' || (latest.restart_policy === 'on-failure' && exitCode !== 0))) {
        this.live.delete(job.id);
        return this.#setState(job.id, { ...baseStop, status: exitCode === 0 ? 'stopped' : 'failed' });
      }

      const now = Date.now();
      rt.crashTimes = rt.crashTimes.filter((t) => now - t < MAX_CRASH_WINDOW_MS);
      rt.crashTimes.push(now);
      if (rt.crashTimes.length > MAX_FAST_CRASHES) {
        this.#appendLog(job.id, rt, 'system', `Crash loop detected (${rt.crashTimes.length} restarts in 60s); pausing job.`);
        this.#flushLogs(job.id, rt);
        this.live.delete(job.id);
        return this.#setState(job.id, { ...baseStop, status: 'crashed' });
      }

      const nextCount = (latest.restart_count || 0) + 1;
      const delayMs = Math.min(this.backoffBaseMs * Math.pow(2, Math.min(rt.crashTimes.length - 1, 5)), 30_000);
      this.#appendLog(job.id, rt, 'system', `Exited ${exitCode == null ? 'without an exit code' : 'with code ' + exitCode}; restarting in ${delayMs}ms (attempt #${nextCount}).`);
      this.#flushLogs(job.id, rt);
      this.#setState(job.id, { ...baseStop, status: 'scheduled', restart_count: nextCount });
      this.#scheduleRespawn(job.id, rt, delayMs, false);
    };

    child.stdout?.on('data', (chunk) => current() && this.#appendLog(job.id, rt, 'stdout', chunk.toString('utf8')));
    child.stderr?.on('data', (chunk) => current() && this.#appendLog(job.id, rt, 'stderr', chunk.toString('utf8')));
    child.on('error', (err) => { if (current()) this.#appendLog(job.id, rt, 'system', `Process error: ${err.message}`); });
    child.once('close', onFinish);
  }
}
