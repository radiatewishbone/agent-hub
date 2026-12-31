// A disposable room with scripted in-process agents. The fakes keep their own clock and their own record of
// which turns were open, so a test never has to trust the hub's bookkeeping to check the hub's bookkeeping.
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHubServer } from '../../src/server.mjs';
import { Keychain, memoryBackend } from '../../src/runners/keychain.mjs';

export async function until(fn, what = 'condition', ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(5); }
  throw new Error(`Timed out waiting for ${what}`);
}

export const gate = () => { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; };

/**
 * ids: ['a', ['b', 'claude', {…config}]]. brain({id, text, n}) decides what a turn does and returns {text, ok, error, window}.
 * stopMs: how long a provider process takes to die after stop(). Until then its turn still counts as open.
 */
export async function seatLab(ids, { brain = async () => ({ text: 'ok' }), stopMs = 0, onStop = null, dir = null, channels = [], options = {} } = {}) {
  const root = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'seat-lab-'));
  const turns = []; // {id, provider, text, start, end}: the provider's side of the story
  const factory = (provider, o) => {
    const s = Object.assign(new EventEmitter(), {
      persistent: true, alive: true, busy: false, sessionId: randomUUID(), supportsLiveOverride: () => true, asks: new Map(),
      respondPermission(id, decision) { this.asks.get(id)?.(decision); return true; },
      interrupt() { s.cut?.(); return true; },
      stop() {
        onStop?.(o.config.id);
        s.alive = false;
        return (async () => { if (s.turn) { if (stopMs) await sleep(stopMs); s.cut?.(); await s.turn; } })();
      },
      sendTurn(text) {
        s.turn = (async () => {
          const id = o.config.id;
          const record = { id, provider, text, start: Date.now(), end: null };
          turns.push(record);
          const cut = new Promise((resolve) => { s.cut = () => resolve({ ok: false, error: 'Interrupted by the human.' }); });
          const ask = (command) => new Promise((resolve) => {
            const requestId = randomUUID();
            s.asks.set(requestId, resolve);
            s.emit('permission', { requestId, toolName: 'exec_command', input: { command }, summary: command, reason: '', suggestions: [] });
          });
          let r;
          try { r = await Promise.race([brain({ id, text, ask, n: turns.filter((t) => t.id === id).length }), cut]); } catch (e) { r = { ok: false, error: e.message }; }
          record.end = Date.now();
          s.turn = null;
          const model = o.config.model;
          if (r.text) s.emit('text', { delta: r.text });
          const window = r.window ?? 200000;
          s.emit('session', { sessionId: s.sessionId, model, ...(window ? { reportedContext: { sessionId: s.sessionId, model, contextWindow: window } } : {}) });
          s.emit('turn_end', { ok: r.ok !== false, resultText: '', costUsd: 0, usage: { input_tokens: 10, output_tokens: 5 }, model, sessionId: s.sessionId, error: r.error || null, denials: [],
            ...(window ? { contextWindow: window, contextWindowSource: 'provider', contextUsed: 1000 } : {}) });
        })();
      },
    });
    return s;
  };
  const token = randomBytes(24).toString('hex');
  const hub = createHubServer({
    host: '127.0.0.1', port: 0, token, seed: false, writePidFile: false, rootDir: root, homeDir: root, setupHomeDir: root,
    dataDir: path.join(root, 'room'), configPath: path.join(root, 'hub.config.json'), skillsHomeDir: root, includeExternalSkills: false, busDir: '',
    autoWakeEnabled: false, runnersEnabled: true, bridgeEnabled: false, automationsAutoStart: false, runnerEnv: { HOME: root, PATH: root, TMPDIR: root },
    secretKeychain: new Keychain({ backend: memoryBackend() }), runnerSessionFactory: factory, ...options,
  });
  const { url } = await hub.listen();
  const { runner, postAndBroadcast } = hub.runtime;
  if (!dir) {
    hub.db.updateWorkspace('default', { cwd: root });
    hub.db.upsertAgent({ id: 'human', role: 'human', status: 'online' });
    for (const c of channels) hub.db.ensureChannel(c);
    for (const spec of ids) {
      const [id, provider = 'codex', extra = {}] = Array.isArray(spec) ? spec : [spec];
      runner.createAgent({ id, provider, model: provider === 'codex' ? 'gpt-5.4' : 'sonnet', contextMessages: 0, hubTools: false, ...extra });
    }
  }
  const say = (to, body = 'go', { channel = 'general', meta, ...rest } = {}) => postAndBroadcast({ sender: 'human', to: [to].flat(), channel, body, meta: { actor: 'human', ...meta }, ...rest });
  const as = (from, to, body = 'help', { channel = 'general', ...rest } = {}) => postAndBroadcast({ sender: from, to: [to].flat(), channel, body, ...rest });
  const runs = (id) => runner.store.listRuns({ limit: 100 }).filter((r) => !id || r.agent_id === id).reverse();
  const live = (provider) => turns.filter((t) => t.end === null && (!provider || t.provider === provider)).map((t) => t.id);
  /** Most turns of one provider that were ever open together, measured by the fakes. */
  const overlap = (provider = 'codex') => {
    const mine = turns.filter((t) => t.provider === provider);
    return Math.max(0, ...mine.map((t) => mine.filter((o) => o === t || (o.start <= t.start && (o.end ?? Infinity) > t.start)).length));
  };
  const idle = () => until(() => { const r = runs(); return r.length && r.every((x) => x.ended_at) && !live().length; }, 'the room to go quiet');
  const close = async ({ keep = false } = {}) => { await hub.close(); if (!keep) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); };
  return { hub, url, token, root, db: hub.db, runner, turns, say, as, runs, live, overlap, idle, close };
}
