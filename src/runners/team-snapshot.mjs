import { accountKey } from './plan-limits.mjs';
import { hold, serialAccount } from './execution.mjs';
import { resolveAgentCommand } from './env.mjs';
import { checkTerms } from './terms.mjs';
import { PROVIDERS } from './schema.mjs';
import { getModelPricing } from './presets.mjs';
import { createHash } from 'node:crypto';

const fingerprint = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// Called synchronously in one read transaction. Do not call CLI version/login,
// load credentials, or expose prompts, paths or account keys.
export function teamSnapshot(runner, input, allowed, day, task, run = null) {
  const { db, store } = runner;
  const { workspace, channel } = input;
  const room = db.getChannel(channel);
  if (!room || room.archived || room.workspace_id !== workspace || room.name !== channel) throw new Error('Room unavailable');
  const blockers = [];
  const tasks = runner.runtime.tasks;
  if (task) {
    if (
      !['offered', 'accepted', 'working'].includes(task.status) ||
      task.pending_stop ||
      task.recovery ||
      tasks.pending(task.id).some((p) => p.run !== run) ||
      task.lease?.held ||
      task.lease?.expired
    )
      blockers.push('Inspect task state, attempts and grants before planning');
    if (db._stmt('SELECT changed FROM tasks WHERE id=?').get(task.id)?.changed !== task.evidence_seq)
      blockers.push('Task evidence changed; compare again');
    if (task.blocked.length || task.dependency_issue) blockers.push('Prerequisite evidence not clear');
    if (task.risks && !Object.values(input.risks).includes('required'))
      blockers.push('Mark an investigation required or resolve findings in Tasks');
    if (task.lease && (task.lease.uid !== task.uid || task.lease.revision !== task.revision)) blockers.push('Task grant changed');
    if (task.review && task.lease && !tasks.reviews.credential(tasks.grant(task.id)?.credential, task.owner, task.uid, task))
      blockers.push('Protected grant credential unavailable');
    const lead = task.owner || task.target;
    if (
      (lead && tasks.member(lead, task) !== (task.uid || task.target_uid)) ||
      (task.review && tasks.member(task.reviewer, task) !== task.reviewer_uid)
    )
      blockers.push('Task identity changed');
  }
  // Rechecking a reserved probe must not count its own turn as contention.
  const reserved = run && store.getRun(run);
  const states = [...runner.agents.values()].map((st) =>
    run && st.current?.run_id === run ? { ...st, current: null } : st,
  );
  const busy = states.filter((st) => st.current || st.precompacting || st.finalizing || st.ending);
  const queued = states.reduce((n, st) => n + st.queue.length, 0);
  const pending = new Set(db._stmt(
    'SELECT agent FROM task_attempts WHERE terminal IS NULL AND reconciled IS NULL AND run IS NOT ?',
  ).all(run).map(row => row.agent));
  const occupied = new Set();
  for (const st of states) if (pending.has(st.config.id) || st.queue.length || busy.includes(st)) occupied.add(serialAccount(runner, st.config));
  const cap = runner.memoryConcurrencyCap;
  const agents = states.map((st) => {
    const c = st.config,
      { id, uid, provider, model, approvalMode: approval } = c;
    const config = store.getAgentConfig(id);
    const spec = PROVIDERS[provider];
    const override = st.channelOverrides?.get(channel);
    const limit = runner.limits.hitBy(c, true);
    const login = provider === 'codex' ? runner.codexLogins.get(accountKey(c, runner.baseEnv))?.kind || 'unknown' : null;
    const lifetime = db.getAgentTotalSpend(id);
    const daily = store.agentDailySpend(id, day);
    if (reserved?.agent_id === id && reserved.started_at.slice(0, 10) === day.slice(0, 10)) daily.runs--;
    const remaining = Math.min(
      c.maxBudgetUsd == null ? Infinity : c.maxBudgetUsd - lifetime.cost_usd,
      c.dailyBudgetUsd == null ? Infinity : c.dailyBudgetUsd - daily.spent_usd,
    );
    const usage = db
      ._stmt(
        `SELECT count(*) n, count(CASE WHEN json_valid(accounting_json) THEN CASE
      WHEN json_type(accounting_json,'$.cost.usd') IN ('real','integer') AND
        (json_extract(accounting_json,'$.cost.source')='provider' OR (json_extract(accounting_json,'$.coverage')='observed'
        AND NOT json_extract(accounting_json,'$.cost.missingCache'))) THEN 1 END END) priced
      FROM runner_runs WHERE agent_id=? AND id IS NOT ? AND execution_at IS NOT NULL AND status<>'not_started'`,
      )
      .get(id, run);
    const reason = (() => {
      if (!config || fingerprint(config) !== fingerprint(c) || !uid || db.currentInstanceUid(id) !== uid)
        return 'Instance or configuration changed';
      if (st.deleted || !c.enabled || st.authPaused || st.budgetPaused) return 'Disabled or paused';
      if (!allowed(st) || !db.isAgentAllowedInChannel(channel, id, { workspaceId: workspace })) return 'Room access unavailable';
      if (limit?.wholePlan) return 'Shared plan limit reached';
      if (busy.includes(st) || st.queue.length) return 'Busy or queued';
      if (pending.has(id)) return 'Unresolved task attempt';
      if (st.terms?.block || checkTerms(c).block) return 'Blocked by provider terms';
      const { reason } = hold(runner, st, { task, msg: { channel } });
      if (reason === 'agent_busy') return 'Agent stopping or reserved';
      if (reason === 'workspace_effects') return 'Outstanding workspace effects';
      if (reason === 'provider_capacity') return 'Shared provider occupied';
      const lane = serialAccount(runner, c);
      if (lane && occupied.has(lane)) return 'Shared provider occupied';
      if (override && Object.keys(override).length) return 'Inspect channel override';
      if (!spec?.approvalModes.includes(approval) || !['ask', 'read-only'].includes(approval))
        return 'Requires ask or read-only approval';
      if (provider !== 'openai-compat' && !resolveAgentCommand(c, spec.command, { env: runner.baseEnv }))
        return 'Command unavailable';
      if (
        remaining <= 0 ||
        (remaining < Infinity && (usage.priced < usage.n || lifetime.turns > usage.priced || daily.runs > usage.priced))
      )
        return 'Budget exhausted or history incomplete';
    })();
    const credentials = task?.review
      ? db
          .listParticipantTokens({ agent_id: id })
          .filter((record) => tasks.reviews.credential(record.id, id, uid, task))
          .map((record) => record.id)
      : [];
    const p = getModelPricing(model, { provider, context: c.context });
    return {
      id,
      uid,
      credentials,
      model,
      provider,
      approval,
      reason,
      samples: usage.priced,
      digest: fingerprint([config ?? null, override, limit, login, lifetime, daily, usage]),
      rates: model && p.matched && !p.isLocal && provider !== 'openai-compat' ? { input: p.input, output: p.output } : null,
      remaining: Number.isFinite(remaining) ? remaining : null,
      write: approval === 'ask' && spec?.interactiveApprovals,
      read: approval === 'read-only',
    };
  });
  const configs = agents.filter((a) => !a.reason).map((a) => runner.agents.get(a.id).config);
  const { slots, limits, lanes, notices } = runner.capacity(configs);
  const free =
    runner.closed || runner.paused || runner.memoryPaused
      ? 0
      : Math.max(0, Math.min(slots, cap == null ? 6 : cap - busy.length - [...runner.stopping].filter(c => !c.effects).length - queued));
  return {
    agents,
    lanes,
    notices,
    room: room.created_at,
    blockers,
    task,
    capacity: { configured: states.length, busy: busy.length, queued, cap, slots: free, limits },
  };
}
