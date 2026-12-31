// Read-only projection. Position is a snapshot of waiting work, not a promise
// that the per-agent drain loop will select assignments in that order.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { accountFolder, accountKey } from './plan-limits.mjs';

const age = (at, now) => (at ? Math.max(0, now - Date.parse(at)) : null);
const states = { done: 'completed', error: 'failed', not_started: 'rejected', awaiting_approval: 'waiting for approval' };
// Account keys and run ids stay internal. Projection and dispatch use the same cached login.
// The default account follows the room when a stopped copy is opened in a new home.
// Named accounts retain their distinct identities without persisting a login path.
const digest = key => createHash('sha256').update(key).digest('hex');
const codex = { provider: 'codex' };
const defaultEnv = env => ({ ...env, CODEX_HOME: '' });

export function laneTag(key, baseEnv) {
  if (!key) return null;
  return (key === accountKey(codex, defaultEnv(baseEnv)) ? 'default:' : 'canonical:') + digest(key);
}

export function defaultLane(env) {
  return 'default:' + digest(accountKey(codex, defaultEnv(env)));
}

// A default hold follows a moved room AND retains the original physical login.
export function holdsLane(turn, tag) {
  if (!tag || turn.provider !== 'codex') return false;
  const held = turn.account;
  return !held || (held.startsWith('default') && tag.startsWith('default:')) ||
    held.split(':')[1] === tag.split(':')[1];
}

// Old tags hashed the spelling of a path. Unknown aliases reserve every
// serialized lane until the owner reconciles the original record.
export function recoverLanes(holds, configs, env) {
  const legacy = [...holds].filter(h => h.provider === 'codex' && h.account !== 'default' && !/^(?:default|canonical):[a-f0-9]{64}$/.test(h.account));
  if (!legacy.length) return;
  const names = new Map([[digest(accountKey(codex, defaultEnv(env), false)), 'default']]);
  for (const config of [codex, ...configs]) {
    if (config.provider !== 'codex') continue;
    const folder = accountFolder(config, env);
    if (folder && !existsSync(folder)) continue;
    const tag = laneTag(accountKey(config, env), env);
    names.set(digest(accountKey(config, env, false)), tag);
    names.set(digest(accountKey(config, env)), tag);
  }
  for (const hold of legacy) hold.account = names.get(hold.account) ?? null;
}

export function serialAccount(manager, config) {
  if (config.provider !== 'codex') return null;
  const key = accountKey(config, manager.baseEnv);
  return manager.codexLogins.get(key)?.kind === 'api-key' ? null : key;
}

export function capacity(manager, configs) {
  const limits = {}, groups = new Map(), lanes = {}, notices = [];
  for (const config of configs) {
    const { provider, id } = config;
    limits[provider] ??= 0;
    if (config.enabled === false) continue;
    const key = serialAccount(manager, config);
    if (key) {
      if (!groups.has(key)) groups.set(key, []);
      const group = groups.get(key);
      group.push(id);
      if (group.length > 1) continue;
    }
    limits[provider]++;
  }
  let lane = 1;
  for (const [key, ids] of groups) {
    if (ids.length < 2) continue;
    for (const id of ids) lanes[id] = lane;
    lane++;
    notices.push({ id: 'shared-login', title: `${ids.length} agents share one Codex login`,
      detail: 'They take turns. A teammate on that login can answer only after the current turn ends.' +
        (manager.codexLogins.get(key)?.kind === 'chatgpt' ? '' : ' The login type is unconfirmed, so one agent runs at a time.') });
  }
  const total = Object.values(limits).reduce((a, b) => a + b, 0);
  const slots = Math.min(total, manager.memoryConcurrencyCap ?? total);
  if (slots < total) notices.push({ id: 'memory-limit', title: 'Memory limits simultaneous work',
    detail: `Up to ${slots} agents can work at once across the hub until memory frees up.` });
  return { limits, slots, lanes, notices };
}

export function heldTurns(manager) {
  const turns = [...manager.stopping].filter(c => !c.effects);
  for (const st of manager.agents.values()) {
    const turn = st.current || st.precompacting;
    if (turn) turns.push(turn);
  }
  return turns;
}

export function hold(manager, st, item) {
  if ([...manager.stopping].some(c => c.agent === st.config.id)) return { reason: 'agent_busy' };
  if (manager.paused) return { reason: 'paused' };
  if (manager.memoryPaused) return { reason: 'memory_pause' };
  const own = st.current || st.precompacting || st.ending;
  if (own) return { reason: 'agent_busy', run: own.run_id };
  const active = heldTurns(manager);
  if (manager.memoryConcurrencyCap != null) {
    const all = active.concat([...manager.agents.values()].filter(s => s.finalizing).map(s => s.ending));
    if (all.length >= manager.memoryConcurrencyCap) {
      return { reason: 'memory_capacity', ...(all.length === 1 ? { run: all[0]?.run_id } : {}) };
    }
  }
  const key = serialAccount(manager, st.config);
  const tag = laneTag(key, manager.baseEnv);
  const holder = key && active.find(turn => holdsLane(turn, tag));
  if (holder) return { reason: 'provider_capacity', run: holder.run_id };
  if (manager.effectsBlock(st, item)) return { reason: 'workspace_effects' };
  return st.queue[0] === item ? { reason: 'none_known' } : { reason: 'earlier_request', run: st.queue[0]?.run.id };
}

export function waitingOn(manager, st, item, { channel, sender }) {
  if (!item) return { start: 'unconfirmed', waiting_on: null };
  const h = hold(manager, st, item);
  const turn = manager.agents.get(sender)?.current;
  if (turn && !manager.paused && !manager.memoryPaused) {
    const login = holdsLane(turn, laneTag(serialAccount(manager, st.config), manager.baseEnv));
    const memory = manager.memoryConcurrencyCap === 1;
    if (login || memory) return { start: 'waiting', waiting_on: 'your_turn', elsewhere: !memory };
    if (h.reason === 'memory_capacity' && !st.queue[0]?.carriedBy) {
      return { start: 'waiting', waiting_on: h.reason, holdsMemorySlot: true };
    }
  }
  if (h.reason === 'none_known') return { start: 'unconfirmed', waiting_on: null };
  const holder = h.run && [...manager.agents.values()].find(o => o.current?.run_id === h.run);
  const seq = holder?.current.channel === channel && holder.current.msg.seq;
  const msg = seq && manager.db.getMessage(seq);
  const visible = msg && !msg.deleted_at && msg.channel === channel && !manager.db.isMessageHiddenForViewer(msg, sender);
  return { start: 'waiting', waiting_on: h.reason, ...(visible && h.reason !== 'agent_busy' ? { holder: holder.config.id } : {}) };
}

/** What has been seen of a turn's start. Rows from before `dispatched_at` was kept can only say that the hub had picked them up. */
export const startOf = row => row.followup === 'read' ? 'joined' : row.first_response_at ? 'observed' : row.dispatched_at ? 'sent_to_provider' :
  ['not_started', 'cancelled'].includes(row.status) && !row.execution_at ? 'never_started' :
  row.completed_at || row.ended_at ? 'unknown' : row.execution_at ? 'preparing' : 'waiting';

// Enough changes to follow a long wait, with a fixed ceiling per run.
const MAX_WAITS = 32;
// Admission is known even if the request leaves before the first batched sample.
export const initialWait = from => [{ reason: 'unobserved', from }];
/** Adds a step when the reason or the turn in the way has changed. Returns the new list, or null if nothing changed. */
export function noteWait(waits, h, at) {
  const last = waits.at(-1);
  if (last?.reason === 'more_changes' || (last && last.reason === h.reason && last.run === h.run)) return null;
  return [...waits, waits.length === MAX_WAITS - 1 ? { reason: 'more_changes', from: at } : { ...h, from: at }];
}

export function receipt(row) {
  const {
    id,
    agent_id,
    channel,
    provider,
    trigger_seq,
    status,
    received_at,
    queued_at,
    eligible_at,
    execution_at,
    dispatched_at,
    first_response_at,
    published_at,
    ended_at,
    completed_at,
    block_code,
  } = row;
  const end = eligible_at || execution_at || completed_at || ended_at;
  return {
    id,
    agent_id,
    former: row.former,
    channel,
    provider,
    trigger_seq,
    status,
    received_at,
    queued_at,
    eligible_at,
    execution_at,
    dispatched_at,
    first_response_at,
    published_at,
    ended_at,
    completed_at,
    start: startOf(row),
    ...(row.followup ? { followup: row.followup } : {}),
    reason: block_code,
    state: row.error_kind === 'cancelled' ? 'cancelled' : states[status] || status || 'unknown',
    wait_ms: age(queued_at, end ? Date.parse(end) : Date.now()),
  };
}

export function execution(manager, channel, viewer) {
  const waiting = [],
    agents = [],
    slots = new Map();
  const active = [...manager.agents.values()].filter((s) => !s.deleted);
  const inUse = active.filter((s) => s.current || s.finalizing || s.precompacting).length + [...manager.stopping].filter(c => !c.effects).length;
  const full = manager.memoryConcurrencyCap != null && inUse >= manager.memoryConcurrencyCap;
  const busy = heldTurns(manager);
  const counted = new Set();
  const now = Date.now();
  const visible = (msg) => {
    if (channel && channel !== msg.channel) return false;
    if (!viewer) return true;
    if (!msg.seq) return false;
    const stored = manager.db.getMessage(msg.seq);
    return stored && !stored.deleted_at && !manager.db.isMessageHiddenForViewer(stored, viewer);
  };
  for (const s of active) {
    const { id, provider, enabled } = s.config;
    const running = s.current && visible(s.current.msg) ? s.current : null;
    const preparing = s.precompacting && visible(s.precompacting.msg);
    const account = serialAccount(manager, s.config);
    const limited = account !== null;
    const tag = laneTag(account, manager.baseEnv);
    const paused = manager.paused || manager.memoryPaused;
    const reason = [...manager.stopping].some(c => c.agent === id) ? 'stop unconfirmed' : manager.paused
      ? 'room paused'
      : manager.memoryPaused
        ? 'memory pause'
        : !enabled
          ? 'disabled'
          : s.authPaused
            ? 'authentication required'
            : s.budgetPaused
              ? 'budget paused'
              : s.precompacting
                ? 'preparing context'
                : s.current || s.finalizing
                  ? 'agent busy'
                  : full
                    ? 'memory capacity'
                    : limited && busy.some(turn => holdsLane(turn, tag))
                      ? 'provider capacity'
                      : manager.effectsBlock(s, s.queue[0]) ? 'workspace effects' : null;
    const queued = s.queue.filter((q) => visible(q.msg));
    if (viewer && !running && !preparing && !queued.length) continue;
    const slot = slots.get(provider) || {
      provider,
      occupied: 0,
      capacity: 0,
      waiting: 0,
      policy: limited ? 'serialized' : 'one per enabled agent',
    };
    if (enabled && (!limited || !counted.has(account))) slot.capacity++;
    if (enabled && limited) counted.add(account);
    if (limited) slot.policy = 'one per shared sign-in';
    if (running || preparing) slot.occupied++;
    slot.waiting += queued.length;
    slots.set(provider, slot);
    const state = preparing ? 'preparing context' : running
      ? running.status === 'awaiting_approval'
        ? 'waiting for approval'
        : 'running'
      : paused
        ? 'paused'
        : queued.length
          ? 'queued'
          : s.current || s.finalizing
            ? 'busy'
            : reason?.includes('capacity')
              ? 'capacity-constrained'
              : reason
                ? 'blocked'
                : 'available';
    agents.push({
      agent_id: id,
      provider,
      state,
      context: running?.usageLive?.contextPct ?? null,
      calls: running?.usageLive?.calls ?? null,
      reason: running ? null : reason,
      depth: queued.length,
      ...(!viewer && running?.task ? { task: running.task.task, revision: running.task.revision, stop: manager.runtime.tasks.stop(running.run_id)?.outcome } : {}),
      run: running?.run_id ?? (preparing ? s.precompacting.run.id : undefined),
      trigger_seq: running?.msg.seq ?? (preparing ? s.precompacting.msg.seq : undefined),
      elapsed_ms: running ? now - running.started : null,
    });
    for (const { run } of queued) waiting.push({ ...receipt(run), reason, state: paused ? 'paused' : 'queued' });
  }
  waiting.sort((a, b) => a.queued_at.localeCompare(b.queued_at) || a.trigger_seq - b.trigger_seq);
  const positions = new Map();
  for (const w of waiting) {
    w.position = (positions.get(w.provider) || 0) + 1;
    positions.set(w.provider, w.position);
  }
  const shutdown = [];
  if (!viewer) {
    for (const { agent, provider, run, effects, incomplete } of manager.stopping) {
      shutdown.push({ agent, provider, run, ...(effects ? { effects: true } : {}), ...(incomplete ? { incomplete: true } : {}) });
      const slot = slots.get(provider);
      if (!effects && slot) slot.occupied++;
    }
    for (const s of active) if (s.current?.stopUnknown) {
      shutdown.push({ provider: s.current.provider, run: s.current.run_id, agent: s.config.id });
    }
  }
  return {
    ...(shutdown.length ? { shutdown } : {}),
    scope: viewer ? 'channel-visible work only' : 'room',
    agents,
    slots: [...slots.values()],
    waiting,
    oldest_ms: waiting[0]?.wait_ms ?? null,
    memory_cap: manager.memoryConcurrencyCap,
    paused: manager.paused || manager.memoryPaused,
  };
}
