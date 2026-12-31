// A ticket identifies one original admission. Neither a run ID nor a change
// token is authority to read a request or to follow a retry.
import { createHash } from 'node:crypto';
import { statusError } from '../db.mjs';
import { receipt, waitingOn } from './execution.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const next = {
  paused: 'resume_room', memory_pause: 'memory_recovers', memory_capacity: 'memory_slot_frees',
  provider_capacity: 'login_frees', agent_busy: 'agent_frees', your_turn: 'your_turn_ends',
  earlier_request: 'queue_advances', workspace_effects: 'workspace_released',
  disabled: 'agent_enabled', auth: 'sign_in', budget: 'budget_restored',
};

function snapshot({ runtime, db, boundAgent: sender, authCtx }, channel, seq, agent) {
  const { runner } = runtime;
  if (!runner || runner.closed || !sender || authCtx.boundAgent !== sender || authCtx.actor === 'teammate') return null;
  const { requests, agents, store } = runner;
  const row = requests.sql.prepare(`SELECT * FROM runner_requests WHERE seq=? AND agent=? AND channel=?
    AND sender=? AND delivery='queued'`).get(seq, agent, channel, sender);
  if (!row?.run || requests.member(sender, row) !== row.requester || requests.member(agent, row) !== row.uid) return null;
  const caller = agents.get(sender);
  const st = agents.get(agent);
  if (caller?.config.uid !== row.requester || st?.config.uid !== row.uid || caller.deleted || st.deleted) return null;
  const proof = authCtx.managedProof;
  if (proof) {
    const turn = caller.current;
    if (!turn || turn.interrupted || turn.channel !== channel || turn.run_id !== proof.run ||
        proof.uid !== row.requester || proof.parent !== turn.msg.seq) return null;
  } else if (!authCtx.tokenId || !db.db.prepare('SELECT 1 FROM participant_tokens WHERE id=? AND agent_id=? AND revoked_at IS NULL')
    .get(authCtx.tokenId, sender)) return null;

  const run = store.getRun(row.run);
  if (!run || run.channel !== channel || run.trigger_seq !== seq || run.agent_id !== agent || run.instance_uid !== row.uid ||
      run.joined_run || requests.successor(run) || run.block_code === 'queue_edited') return null;
  const visible = m => m && m.channel === channel && !m.deleted_at && !m.edited_at &&
    !m.meta?.blind_sealed && !m.meta?.blind_round_id && !m.meta?.blind_round &&
    !db.isMessageHiddenForViewer(m, sender) && !db.isMessageHiddenForViewer(m, agent);
  const msg = db.getMessage(seq);
  const stamp = runner.ticketSource(run);
  if (!visible(msg) || msg.sender !== sender || !msg.meta?.scoped_token || (msg.reply_to && !visible(db.getMessage(msg.reply_to))) ||
      !stamp || (run.reply_seq && !visible(db.getMessage(run.reply_seq)))) return null;

  const ref = `${seq}.${agent}.${digest([runtime.ticketScope, row, msg.id, stamp, db.getChannel(channel).created_at])}`;
  const { state, start, wait_ms } = receipt(run);
  const item = st.queue.find(q => q.run.id === run.id);
  const hold = item && waitingOn(runner, st, item, msg);
  const blocker = item ? (!st.config.enabled ? 'disabled' : st.authPaused ? 'auth' : st.budgetPaused ? 'budget' : hold.waiting_on) : null;
  const condition = item ? next[blocker] || 'dispatch' : run.ended_at ? 'finished' :
    run.status === 'awaiting_approval' ? 'approval_decision' : 'turn_progress';
  let own_depth = 0, oldest = null;
  if (item) {
    const admission = requests.sql.prepare('SELECT 1 FROM runner_requests WHERE seq=? AND agent=? AND requester=? AND run=?');
    for (const q of st.queue) {
      if (q.msg.sender !== sender || q.msg.channel !== channel || !visible(db.getMessage(q.msg.seq)) ||
          !admission.get(q.msg.seq, agent, row.requester, q.run.id)) continue;
      own_depth++;
      if (!oldest || q.run.queued_at < oldest.queued_at) oldest = q.run;
    }
  }
  const status = { ref, channel, seq, agent, state, start, blocker, next: condition, own_depth,
    provider: run.provider, available: item ? Number(!blocker) : null,
    ...(typeof msg.meta.revision === 'string' ? { revision: msg.meta.revision } : {}),
    ...(proof || caller.current || caller.ending || caller.precompacting ? { snapshot_only: true } : {}) };
  // Elapsed time alone must never wake a subscriber.
  const oldest_ms = !oldest ? null : oldest.id === run.id ? wait_ms : receipt(oldest).wait_ms;
  return { ...status, version: digest([status, oldest?.queued_at]), wait_ms, oldest_ms };
}

export function issuedTickets(ctx, posted) {
  const tickets = [];
  for (const { status, agent } of posted.delivery?.execution || []) {
    if (status !== 'queued') continue;
    // A projection failure after a committed post must never invite a repost.
    try {
      const ticket = snapshot(ctx, posted.message.channel, posted.message.seq, agent);
      if (ticket) tickets.push(ticket);
    } catch { /* unavailable */ }
  }
  return tickets;
}

export async function readTicket(ctx, args) {
  const { execution_channel: channel, execution_ticket: ref, ticket_version: version, ticket_wait_ms: ms = 0 } = args;
  const match = typeof ref === 'string' && /^(\d{1,16})\.([a-z0-9_-]{1,64})\.[\w-]{43}$/.exec(ref);
  if (!match || !Number.isSafeInteger(Number(match[1])) || typeof channel !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(channel) || channel === 'all' ||
      (args.execution_seq !== undefined && args.execution_seq !== Number(match[1])) ||
      !Number.isInteger(ms) || ms < 0 || ms > 30000 ||
      ((ms || version !== undefined) && (typeof version !== 'string' || !/^[\w-]{43}$/.test(version)))) {
    throw statusError(400, 'Use execution_channel and execution_ticket, plus ticket_version for a wait of 1–30000 ms');
  }
  const read = () => {
    const ticket = snapshot(ctx, channel, Number(match[1]), match[2]);
    return ticket?.ref === ref ? ticket : null;
  };
  const { runtime, signal } = ctx;
  if (signal?.aborted) return { aborted: true };
  let ticket = read();
  if (!ticket) return { refresh: true };
  if (!ms || ticket.snapshot_only || ticket.next === 'finished' || ticket.version !== version) return { ticket };
  const result = await runtime.waitForTicket(() => read()?.version !== version, ms, signal);
  if (signal?.aborted || result.aborted) return { aborted: true };
  if (result.closed) return { closed: true };
  ticket = read();
  return ticket ? { ticket, timeout: Boolean(result.timeout && ticket.version === version) } : { refresh: true };
}
