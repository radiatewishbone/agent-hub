// Read-only projection. Position is a snapshot of waiting work, not a promise
// that the per-agent drain loop will select assignments in that order.
import { accountKey } from './plan-limits.mjs';

const age = (at, now) => (at ? Math.max(0, now - Date.parse(at)) : null);
const states = { done: 'completed', error: 'failed', not_started: 'rejected', awaiting_approval: 'waiting for approval' };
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
    first_response_at,
    published_at,
    ended_at,
    completed_at,
    block_code,
  } = row;
  const end = execution_at || completed_at || ended_at;
  return {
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
    first_response_at,
    published_at,
    ended_at,
    completed_at,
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
  const inUse = active.filter((s) => s.current || s.finalizing).length;
  const full = manager.memoryConcurrencyCap != null && inUse >= manager.memoryConcurrencyCap;
  const lane = (config) => accountKey(config, manager.baseEnv);
  const busy = new Set(
    active.filter((s) => s.current && s.config.provider === 'codex').map((s) => lane(s.current.startedAs || s.config)),
  );
  const counted = new Set();
  const now = Date.now();
  const visible = (msg) => {
    if (channel && channel !== msg.channel) return false;
    if (!viewer) return true;
    const stored = manager.db.getMessage(msg.seq);
    return stored && !stored.deleted_at && !manager.db.isMessageHiddenForViewer(stored, viewer);
  };
  for (const s of active) {
    const { id, provider, enabled } = s.config;
    const running = s.current && visible(s.current.msg) ? s.current : null;
    const account = provider === 'codex' ? lane(s.config) : null;
    const limited = account !== null && manager.codexLogins.get(account)?.kind !== 'api-key';
    const paused = manager.paused || manager.memoryPaused;
    const reason = manager.paused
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
                    : limited && busy.has(account)
                      ? 'provider capacity'
                      : null;
    const queued = s.queue.filter((q) => visible(q.msg));
    if (viewer && !running && !queued.length) continue;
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
    if (running) slot.occupied++;
    slot.waiting += queued.length;
    slots.set(provider, slot);
    const state = running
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
      run: running?.run_id,
      trigger_seq: running?.msg.seq,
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
  return {
    scope: viewer ? 'channel-visible work only' : 'room',
    agents,
    slots: [...slots.values()],
    waiting,
    oldest_ms: waiting[0]?.wait_ms ?? null,
    memory_cap: manager.memoryConcurrencyCap,
    paused: manager.paused || manager.memoryPaused,
  };
}
