import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { HubDB } from '../src/db.mjs';
import { JobSupervisor } from '../src/runners/jobs.mjs';
import { RunnerStore } from '../src/runners/store.mjs';

function fixture(t, dbPath = ':memory:') {
  const db = new HubDB(dbPath);
  const store = new RunnerStore(db);
  const jobs = new JobSupervisor(store);
  const children = [];
  const spawn = t.mock.method(cp, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); if (dbPath === ':memory:') db.close(); });
  const create = (opts) => jobs.createJob({ name: 'fixture', command: 'fixture-only', restart_policy: 'never', ...opts }).id;
  return { jobs, store, children, create, db };
}

test('a stop timeout keeps the child fenced until close, including concurrent controls', async (t) => {
  const { jobs, store, children, create } = fixture(t);
  const id = create({ auto_start: true, restart_policy: 'always' });
  const other = create({ auto_start: true });
  const child = children[0];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { attempt } = jobs.getJobLogs(id, true);
  const notice = jobs.watchJob(id, attempt, 0, 30000, new EventEmitter());
  const stops = Promise.allSettled([jobs.stopJob(id), jobs.stopJob(id), jobs.restartJob(id), jobs.deleteJob(id)]);
  child.emit('error', new Error('stop failed'));
  child.stdout.emit('data', 'still live');
  t.mock.timers.tick(2500);
  assert.equal((await notice).kind, 'output');
  assert.equal((await jobs.watchJob(id, attempt, 2, 30000, new EventEmitter())).kind, 'state');
  for (const r of await stops) assert.equal(r.status, 'rejected');
  assert.equal(store.getJob(id).status, 'unconfirmed');
  assert.equal(store.getJob(id).auto_start, true, 'as the owner set it');
  assert.equal(store.getJobLogs(id).at(-1).text, 'still live');
  assert.throws(() => jobs.startJob(id), /unconfirmed/);
  const retry = jobs.stopJob(id);
  t.mock.timers.tick(2500);
  await assert.rejects(retry, /unconfirmed/);
  await assert.rejects(jobs.deleteJob(id), /unconfirmed/);
  jobs.startAutoJobs();
  assert.equal(children.length, 2);
  assert.equal(store.getJob(other).status, 'running');
  child.stderr.emit('data', 'late');
  child.emit('close', null, 'SIGTERM');
  assert.equal(store.getJobLogs(id).at(-1).text, 'late');
  assert.equal(store.getJob(id).status, 'stopped');
  assert.equal(store.getJob(id).last_exit_code, null);
  t.mock.timers.tick(60000);
  assert.equal(children.length, 2);
  jobs.startJob(id);
  children[2].stdout.emit('data', 'new');
  const deleting = jobs.deleteJob(id);
  children[2].emit('close', 0);
  assert.equal(await deleting, true);
  child.emit('close', 9);
  assert.equal(store.getJob(id), null);
  children[1].emit('close', 0);
});

test('failures and retries retain a bounded UTF-8 tail and clear stale exit codes', async (t) => {
  const { jobs, store, children, create } = fixture(t);
  const id = create({ restart_policy: 'on-failure' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  jobs.startJob(id);
  children[0].emit('close', 7);
  assert.equal(store.getJob(id).last_exit_code, 7);
  t.mock.timers.tick(400);
  assert.equal(store.getJob(id).last_exit_code, null);
  for (let i = 0; i < 10; i++) children[1].stdout.emit('data', '界'.repeat(5000));
  children[0].stderr.emit('data', 'obsolete');
  children[1].emit('close', 0);
  const logs = store.getJobLogs(id);
  assert.match(logs.at(-1).text, /^界+$/);
  assert.ok(Buffer.byteLength(logs.map(l => l.text).join('')) <= 32768);
  assert.equal(store.getJob(id).last_exit_code, 0);
  const restarted = await jobs.restartJob(id);
  assert.equal(restarted.last_exit_code, null);
  const stopping = Promise.all([jobs.stopJob(id), jobs.stopJob(id)]);
  children[2].emit('close', null);
  for (const job of await stopping) assert.equal(job.status, 'stopped');
});

test('shutdown and recovery never signal or restart an unresolved child', async (t) => {
  const { jobs, store, children, create, db } = fixture(t);
  const id = create({ auto_start: true });
  const legacy = create();
  store.updateJob(legacy, { status: 'running', pid: 1234, auto_start: true, last_exit_code: 7, last_started_at: new Date().toISOString() });
  const kill = t.mock.method(process, 'kill', () => true); // 1234 still runs.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = jobs.close();
  t.mock.timers.tick(2500);
  await closing;
  const fresh = new JobSupervisor(new RunnerStore(db));
  children[0].emit('close', 9);
  fresh.startAutoJobs();
  assert.equal(children.length, 1);
  for (const key of [id, legacy]) {
    const row = store.getJob(key);
    assert.equal(row.status, 'unconfirmed');
    assert.equal(row.pid, key === legacy ? 1234 : null);
    assert.equal(row.auto_start, true);
    assert.equal(row.last_exit_code, null);
    await assert.rejects(fresh.restartJob(key), /unconfirmed/);
    await assert.rejects(fresh.deleteJob(key), /unconfirmed/);
  }
  assert.ok(kill.mock.calls.every((call) => call.arguments[1] === 0), 'it only looks');
});

test('after a sudden end a job comes back by itself, unless its process may still be there', (t) => {
  const { store, children, create, db } = fixture(t);
  const left = new Set();
  t.mock.method(process, 'kill', (pid) => {
    if (left.has(Math.abs(pid))) return true;
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
  const uptime = t.mock.method(os, 'uptime', () => 86_400);
  const id = create({ auto_start: true });
  const next = (started, pid) => {
    store.updateJob(id, { status: 'running', pid, last_started_at: new Date(Date.now() - started).toISOString() });
    const before = children.length;
    new JobSupervisor(new RunnerStore(db)).startAutoJobs();
    const { status, auto_start } = store.getJob(id);
    return [status, auto_start, children.length - before];
  };
  left.add(4242);
  assert.deepEqual(next(60_000, 4242), ['unconfirmed', true, 0], 'its process is still there');
  assert.deepEqual(next(60_000, null), ['unconfirmed', true, 0], 'the room ended before it knew the process');
  assert.deepEqual(next(60_000, 4343), ['running', true, 1], 'its process is gone');
  uptime.mock.mockImplementation(() => 30);
  assert.deepEqual(next(60_000, 4242), ['running', true, 1], 'the computer has started again, 4242 is another program');

  // The process that was still there ends later. The next start sees that.
  uptime.mock.mockImplementation(() => 86_400);
  assert.equal(next(60_000, 4242)[0], 'unconfirmed');
  left.clear();
  new JobSupervisor(new RunnerStore(db)).startAutoJobs();
  assert.equal(store.getJob(id).status, 'running');
});

test('a concurrent stop cancels restart and the old child cannot write into a later run', async (t) => {
  const { jobs, children, create, store } = fixture(t);
  const id = create({ auto_start: true });
  const restart = jobs.restartJob(id);
  children[0].emit('close', 9);
  const stop = jobs.stopJob(id);
  await assert.rejects(restart, /cancelled/);
  assert.equal((await stop).status, 'stopped');
  assert.equal(children.length, 1);
  jobs.startJob(id);
  const next = jobs.restartJob(id);
  children[1].emit('close', 0);
  assert.equal((await next).status, 'running');
  children[2].stdout.emit('data', 'new');
  children[2].emit('close', 0);
  children[1].stderr.emit('data', 'old');
  children[1].emit('close', 9);
  assert.equal(store.getJobLogs(id).at(-1).text, 'new');
  assert.equal(store.getJob(id).last_exit_code, 0);
});

test('legacy scheduled jobs resume and oversized legacy logs shrink before new output', (t) => {
  const { create, children, store, db } = fixture(t);
  const id = create();
  const logs = Array.from({ length: 100 }, () => ({ text: '界'.repeat(4096) }));
  store.updateJob(id, { status: 'scheduled', auto_start: true, logs_json: JSON.stringify(logs) });
  const earlier = create();
  store.updateJob(earlier, { status: 'interrupted' });
  db.db.exec('ALTER TABLE runner_jobs DROP COLUMN exit_revision');
  const fresh = new JobSupervisor(new RunnerStore(db));
  assert.equal(fresh.getJobLogs(id).logs.length, 2);
  assert.equal(store.getJob(earlier).status, 'stopped', 'it could be started before the update, and still can');
  fresh.startAutoJobs();
  assert.equal(children.length, 1);
  children[0].emit('close', 0);
  assert.equal(store.getJobLogs(id).length, 2);
});

test('timed out restart and delete never run later, even on close', async (t) => {
  const { jobs, store, children, create } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['restartJob', 'deleteJob']) {
    const id = create({ auto_start: true, interval_sec: 1 });
    const child = children.at(-1);
    const pending = jobs[action](id);
    t.mock.timers.tick(2500);
    await assert.rejects(pending, { status: 409 });
    assert.equal(store.getJob(id).status, 'unconfirmed');
    assert.throws(() => jobs.confirmExit(id, { verified: true, revision: '' }), { status: 409 });
    child.emit('close', 0);
    t.mock.timers.tick(5000);
    assert.equal(store.getJob(id).status, 'stopped');
  }
  assert.equal(children.length, 2);
});

test('one-shot job watches coalesce output and observe failure even across registration', async t => {
  const { jobs, create, children } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = create({ auto_start: true, restart_policy: 'on-failure' });
  const { attempt, version } = jobs.getJobLogs(id, true);
  const res = new EventEmitter();
  const watch = v => jobs.watchJob(id, attempt, v, 1000, res);
  children[0].stdout.emit('data', 'first');
  const output = watch(version);
  children[0].stdout.emit('data', 'second');
  t.mock.timers.tick(250);
  assert.deepEqual(await output, { kind: 'output', version: 2 });
  const end = watch(2);
  t.mock.timers.tick(999);
  children[0].stderr.emit('data', 'final error');
  children[0].emit('close', 7);
  assert.deepEqual(await end, { kind: 'state', version: 4 });
  assert.equal((await watch(2)).kind, 'state');
  assert.equal(jobs.getJobLogs(id, true).logs.at(-2).text, 'final error');
  assert.equal(jobs.getJobLogs(id, true).last_exit_code, 7);
  assert.equal(jobs.listJobs()[0].last_exit_code, 7);
  assert.equal(res.listenerCount('close'), 0);
  t.mock.timers.tick(400);
  assert.notEqual(jobs.getJobLogs(id, true).attempt, attempt);
  assert.throws(() => watch(2), { status: 409 });
  children[1].emit('close', 0);
});

test('a deadline or disconnect releases the watch only, and Stop still reports final output', async t => {
  const { jobs, create, children } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = create({ auto_start: true });
  const { attempt } = jobs.getJobLogs(id, true);
  const res = new EventEmitter();
  const watch = ms => jobs.watchJob(id, attempt, 0, ms, res);
  assert.throws(() => watch(30001), { status: 400 });
  const pending = Array.from({ length: 16 }, () => jobs.watchJob(id, attempt, 0, 10, new EventEmitter()));
  assert.throws(() => watch(10), { status: 429 });
  t.mock.timers.tick(10);
  await Promise.all(pending);
  const timeout = watch(100);
  t.mock.timers.tick(100);
  assert.equal((await timeout).kind, 'timeout');
  const disconnected = watch(100);
  res.emit('close');
  assert.equal((await disconnected).kind, 'cancelled');
  assert.equal(jobs.attempts.get(id).listeners.size, 0);
  assert.equal(jobs.getJobLogs(id, true).status, 'running');
  const end = watch(100);
  const stopping = jobs.stopJob(id);
  children[0].stderr.emit('data', 'cleanup');
  children[0].emit('close', null);
  assert.equal((await end).kind, 'state');
  await stopping;
  assert.equal(jobs.getJobLogs(id, true).logs.at(-1).text, 'cleanup');
  assert.equal(children.length, 1);
  assert.equal(res.listenerCount('close'), 0);
});

test('heavy retries and intervals need free capacity or a later manual start', (t) => {
  const { jobs, store, children, create } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = create({ heavy: true, auto_start: true, restart_policy: 'on-failure' });
  children[0].stdout.emit('data', 'first');
  children[0].emit('close', 2);
  const interval = create({ heavy: true, auto_start: true, interval_sec: 1 });
  children[1].emit('close', 0);
  const hold = create({ heavy: true, auto_start: true });
  t.mock.timers.tick(1000);
  assert.equal(children.length, 3);
  for (const id of [retry, interval]) {
    assert.equal(store.getJob(id).restart_count, 0);
    assert.equal(store.getJob(id).status, 'blocked');
    assert.equal(store.getJob(id).auto_start, true);
  }
  assert.equal(store.getJob(retry).last_exit_code, 2);
  assert.equal(store.getJobLogs(retry)[0].text, 'first');
  assert.equal(store.getJob(hold).status, 'running');
  children[2].emit('close', 0);
  for (const id of [hold, retry, interval]) store.updateJob(id, { auto_start: false });
  jobs.startAutoJobs();
  t.mock.timers.tick(60000);
  assert.equal(children.length, 3);
  jobs.startJob(retry);
  assert.equal(children.length, 4);
  children[3].emit('close', 1);
  t.mock.timers.tick(1000);
  assert.equal(children.length, 5);
  assert.equal(store.getJob(retry).restart_count, 1);
});

test('heavy capacity survives stop timeout, shutdown, migration and orphan recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-test-'));
  const file = path.join(dir, 'room.db');
  const { jobs, db, children, create } = fixture(t, file);
  let open = db;
  t.after(() => { open?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const active = create({ heavy: true, auto_start: true });
  const next = create({ heavy: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = jobs.stopJob(active);
  assert.equal(jobs.startJob(next).status, 'blocked');
  t.mock.timers.tick(2500);
  await assert.rejects(stop, /unconfirmed/);
  assert.equal((await jobs.restartJob(next)).status, 'blocked');
  await jobs.close();
  jobs.store.updateJob(next, { auto_start: true });
  jobs.store.migrate();
  const stale = jobs.store.getJob(active).exit_revision;
  db.close();
  open = null;
  open = new HubDB(file);
  const store = new RunnerStore(open);
  const fresh = new JobSupervisor(store);
  children[0].emit('close', 0);
  fresh.startAutoJobs();
  assert.equal(store.getJob(next).status, 'blocked');
  assert.equal(children.length, 1);
  const revision = store.getJob(active).exit_revision;
  assert.throws(() => fresh.confirmExit(active, { verified: true, revision: stale }), /unconfirmed/);
  assert.equal(fresh.startJob(next).status, 'blocked');
  fresh.confirmExit(active, { verified: true, revision });
  assert.equal(children.length, 1);
  fresh.startJob(next);
  fresh.startJob(next);
  assert.equal(fresh.startJob(active).status, 'blocked');
  assert.equal(children.length, 2);
});

test('heavy designation defaults off for legacy rows and never displaces an orphan', async (t) => {
  const { jobs, store, create, children } = fixture(t);
  const legacy = create();
  store.db.exec('ALTER TABLE runner_jobs DROP COLUMN heavy');
  store.migrate();
  assert.equal(store.getJob(legacy).heavy, false);
  jobs.startJob(legacy);
  const orphan = create({ heavy: true });
  store.updateJob(orphan, { status: 'running', pid: null });
  const next = create({ heavy: true });
  assert.equal(store.beginJob(orphan), false);
  assert.equal(store.getJob(orphan).status, 'running');
  await assert.rejects(jobs.deleteJob(orphan), /unconfirmed/);
  assert.equal(jobs.startJob(next).status, 'blocked');
  store.migrate();
  assert.equal(store.getJob(orphan).status, 'unconfirmed');
  assert.equal(jobs.startJob(next).status, 'blocked');
  jobs.confirmExit(orphan, { verified: true, revision: store.getJob(orphan).exit_revision });
  assert.equal(jobs.startJob(next).status, 'running');
  assert.equal(children.length, 2);
});
