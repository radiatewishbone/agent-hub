import { extractMentions } from '../config.mjs';
import { mentionPattern, mentionText } from '../public/assets/mentions.js';

// Routing masks code and URLs. That projection is not the instruction: even
// a single space inside a literal may matter. Consume only a leading address
// list, never mention-shaped operands inside the request itself.
function instruction(body) {
  let rest = body.trim().replace(/^(?:done|posted|finished)[.!,:;\s]+/i, '');
  const address = mentionPattern();
  while (rest.startsWith('@') || rest.startsWith('*@') || rest.startsWith('**@')) {
    const token = rest.match(/^[^\s,:;]+/)[0];
    const plain = mentionText(token);
    address.lastIndex = 0;
    if (address.exec(plain)?.[0] !== plain || !plain.startsWith('@')) break;
    rest = rest.slice(token.length).replace(/^[,:;\s]+/, '');
  }
  return rest;
}

// Index actual runner deliveries, not words like "review" or "PASS". Only
// references survive here. Reconstruct outcomes from live authority and runs.
export class Requests {
  constructor(manager) {
    this.manager = manager;
    this.sql = manager.store.db;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS runner_requests (
      seq INTEGER, agent TEXT, uid TEXT, sender TEXT, requester TEXT,
      workspace TEXT, channel TEXT, delivery TEXT, reason TEXT, run TEXT,
      PRIMARY KEY(seq,agent));
      CREATE TABLE IF NOT EXISTS runner_request_relays (
        seq INTEGER, agent TEXT, relay TEXT UNIQUE NOT NULL, PRIMARY KEY(seq,agent));
      CREATE TABLE IF NOT EXISTS runner_request_handoffs (
        original TEXT PRIMARY KEY, successor TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS requests_by_sender ON runner_requests(requester,channel,seq)`);
  }

  accessible(row) {
    const channel = this.manager.db.getChannel(row.channel);
    return channel && !channel.archived && channel.workspace_id === row.workspace;
  }

  member(name, scope) {
    const { db } = this.manager;
    if (!this.accessible(scope) || !db.isAgentAllowedInChannel(scope.channel, name)) return null;
    if (name === db.defaultHuman) return 'local-owner';
    return db.currentInstanceUid(name) || null;
  }

  // Only the original request index can identify the run that was left
  // queued on restart. Never infer its identity from a matching trigger.
  recovery(message, agent) {
    const row = this.sql.prepare(
      `SELECT r.* FROM runner_requests r JOIN runner_runs t ON t.id=r.run
       WHERE r.seq=? AND r.agent=? AND r.sender=? AND r.channel=?
       AND t.trigger_seq=r.seq AND t.instance_uid=r.uid AND t.agent_id=r.agent AND t.channel=r.channel
       AND t.status='not_started' AND t.execution_at IS NULL AND t.error='hub restarted before it started'`,
    ).get(message.seq, agent, message.sender, message.channel);
    return row && this.member(agent, row) === row.uid && this.member(row.sender, row) === row.requester
      ? { id: row.run, code: 'owner_retry' }
      : null;
  }

  record(message, deliveries, runs = new Map(), correction = false) {
    if (!deliveries.length || message.meta?.blind_sealed || message.meta?.blind_round_id || message.meta?.blind_round) return;
    const { db } = this.manager;
    const { channel, sender, seq } = message;
    const workspace = db.getChannel(channel)?.workspace_id;
    const requester = this.member(sender, { channel, workspace });
    if (!requester) return;
    for (const { agent, status, reason, relay_id } of deliveries) {
      const uid = this.member(agent, { channel, workspace });
      if (!uid) continue;
      // Bind once, before a later manual rerun can reuse this trigger.
      const run = runs.get(agent);
      const inserted = this.sql
        .prepare('INSERT OR IGNORE INTO runner_requests VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(seq, agent, uid, sender, requester, workspace, channel, status, reason || '', run || null);
      if (relay_id && (inserted.changes || (correction && this.recovery(message, agent)))) {
        this.sql.prepare('INSERT INTO runner_request_relays VALUES (?,?,?)').run(seq, agent, relay_id);
      }
    }
  }

  echoes(ctx, requester, body) {
    const seen = new Set();
    const text = instruction(body);
    const generic = /^(?:please )?(?:review|inspect|check)(?: (?:this|it))?[.!?]*$/i.test(text);
    const exact = new Map();
    const review =
      /^(?:please )?(?:review|inspect|check)(?: (?:this|it|(?:the |these )?(?:edits|changes|patch|diff)))?[.!?]*$/i;
    const { db } = this.manager;
    const rows = this.sql
      .prepare(
        `SELECT * FROM runner_requests
      WHERE requester=? AND channel=? AND seq>? AND delivery IN ('queued','pending_relay')`,
      )
      .all(requester, ctx.channel, ctx.startedSeq);
    for (const row of rows) {
      const { seq, uid, agent, sender } = row;
      if (!this.accessible(row) || this.member(sender, row) !== requester || this.member(agent, row) !== uid) continue;
      const m = db.getMessage(seq);
      if (
        !m ||
        m.sender !== sender ||
        m.channel !== row.channel ||
        m.deleted_at ||
        m.edited_at ||
        m.meta.managed ||
        m.meta.blind_sealed ||
        m.meta.blind_round_id ||
        m.meta.blind_round ||
        db.isMessageHiddenForViewer(m, agent) ||
        db.isMessageHiddenForViewer(m, sender)
      )
        continue;
      const earlier = instruction(m.body);
      // Only a bare closing review can stand in for an earlier request
      // about these changes. A status check or a different revision is work.
      if (text === earlier || (generic && !m.meta.revision && (m.meta.intent === 'review' || review.test(earlier)))) {
        seen.add(uid);
        if (body === m.body && m.kind === 'chat' && !m.meta.run_id && !m.meta.outside) {
          if (!exact.has(seq)) exact.set(seq, { message: m, targets: new Set() });
          exact.get(seq).targets.add(agent);
        }
      }
    }
    // Link only an identical post with all current recipients accounted for.
    // A new or changed recipient must still pass through normal routing.
    if (exact.size) {
      const { mentions, mentionAll, unresolved, unknown } = extractMentions(body, [], db.mentionParseContext());
      if (mentions.length && !mentionAll && !unresolved?.length && !unknown?.length) {
        for (const { message, targets } of exact.values()) {
          if (targets.size === mentions.length && mentions.every((id) => targets.has(id)))
            return { seen, post: message };
        }
      }
    }
    return { seen };
  }

  // The successor must be durable before it becomes visible to the queue.
  // A refused admission leaves neither a retry block nor an orphan run.
  createRun(prior, args) {
    const { store } = this.manager;
    if (!prior) return store.createRun(args);
    this.sql.exec('SAVEPOINT automatic_successor');
    try {
      const run = store.createRun(args);
      const marked = store.updateRun(prior.id, { block_code: prior.code });
      if (marked?.block_code !== prior.code) throw new Error('Could not mark the previous attempt');
      const link = this.sql.prepare('INSERT INTO runner_request_handoffs VALUES (?,?,?)').run(prior.id, run.id, args.trigger_seq);
      if (!link.changes) throw new Error('Could not link the new attempt');
      if (prior.wait) {
        if (marked.agent_id !== run.agent_id || marked.instance_uid !== run.instance_uid ||
            marked.channel !== run.channel || marked.trigger_seq !== run.trigger_seq)
          throw new Error('Plan wait does not match the previous attempt');
        store.updateLimitWait(prior.wait, { run_id: run.id });
      }
      this.sql.exec('RELEASE automatic_successor');
      return run;
    } catch (error) {
      this.sql.exec('ROLLBACK TO automatic_successor; RELEASE automatic_successor');
      throw error;
    }
  }

  successor(run) {
    const link = this.sql.prepare('SELECT successor,seq FROM runner_request_handoffs WHERE original=?').get(run.id);
    // A missing link is uncertain, never permission to repeat accepted work.
    return link || (['owner_retry', 'model_retry', 'plan_retry', 'quota_handoff', 'budget_handoff'].includes(run.block_code) ? {} : null);
  }

  // Legacy waits have no owner run. Block a duplicate without attributing a result.
  planWait(run) {
    return this.sql.prepare(`SELECT start_at,run_id FROM runner_limit_waits
      WHERE status='waiting' AND instance_uid=? AND agent_id=? AND channel=? AND trigger_seq=? AND (run_id=? OR run_id='')`)
      .get(run.instance_uid, run.agent_id, run.channel, run.trigger_seq, run.id);
  }

  attempts(row, run, visible) {
    const seen = new Set();
    let transfer = '';
    let reply = null;
    while (run && !seen.has(run.id)) {
      seen.add(run.id);
      const { id, agent_id, block_code } = run;
      if (block_code === 'queue_edited' || this.manager.store.runSources(id).some(s => s.queueEdit))
        return { outcome: 'edited', reason: 'queue_edited' };
      if (run.reply_seq) {
        const m = this.manager.db.getMessage(run.reply_seq);
        if (!visible(m) || m.sender !== agent_id || this.manager.db.isMessageHiddenForViewer(m, agent_id)) return null;
        if (!transfer) reply = m;
      }
      const st = this.manager.agents.get(agent_id);
      if (
        (run.status === 'interrupted' && /^hub (restarted|stopped|closed)/i.test(run.error || '')) ||
        (st?.current?.run_id === id && (st.current.interrupted || st.current.stopUnknown))
      ) break;
      const link = this.successor(run);
      if (link) {
        if (!link.successor) break;
        const next = this.manager.store.getRun(link.successor);
        if (!next || next.trigger_seq !== link.seq || next.channel !== row.channel ||
            this.member(next.agent_id, row) !== next.instance_uid) break;
        if (['owner_retry', 'model_retry', 'plan_retry'].includes(block_code)) {
          if (next.agent_id !== agent_id || next.instance_uid !== run.instance_uid || link.seq !== run.trigger_seq) break;
        } else {
          const msg = this.manager.db.getMessage(link.seq);
          if (transfer || !['quota_handoff', 'budget_handoff'].includes(block_code) ||
              !visible(msg) || msg.sender !== 'system' || msg.kind !== 'handoff' || !msg.meta?.auto_failover ||
              msg.meta.agent_handoff?.from_agent !== agent_id ||
              msg.meta.agent_handoff?.to_agent !== next.agent_id || this.manager.db.isMessageHiddenForViewer(msg, next.agent_id)) break;
          transfer = block_code;
        }
        run = next;
        continue;
      }
      const wait = ['error', 'not_started'].includes(run.status) && this.planWait(run);
      if (wait && !wait.run_id) break;
      if (wait) return { outcome: 'waiting', reason: 'plan_wait', start_at: wait.start_at, reply };
      const live = (st?.ending?.run_id === id && run.status === 'running') || st?.current?.run_id === id ||
        st?.queue.some((q) => q.run?.id === id) || (st?.precompacting && run.status === 'queued' && !run.error);
      const outcome = live ? 'waiting' :
        { done: 'completed', error: 'failed', interrupted: 'stopped', cancelled: 'stopped', not_started: 'refused' }[run.status] || 'unknown';
      return {
        outcome: transfer && ['completed', 'waiting'].includes(outcome) ? 'handed_off' : outcome,
        reason: transfer || block_code,
        reply,
      };
    }
    return { outcome: 'unknown', reason: transfer || run?.block_code };
  }

  returnPath(row, reply) {
    if (!reply) return 'unconfirmed';
    const back = this.sql
      .prepare(
        `SELECT r.delivery,r.reason,l.relay FROM runner_requests r
      LEFT JOIN runner_request_relays l USING(seq,agent)
      WHERE r.seq=? AND r.agent=? AND r.uid=? AND r.sender=? AND r.requester=? AND r.channel=? AND r.workspace=?`,
      )
      .get(reply.seq, row.sender, row.requester, row.agent, row.uid, row.channel, row.workspace);
    if (!back || back.delivery !== 'pending_relay') return back?.reason || back?.delivery || 'unconfirmed';
    const relay = back.relay && this.manager.db.getPendingRelay(back.relay);
    if (
      !relay ||
      relay.source_seq !== reply.seq ||
      relay.channel !== row.channel ||
      relay.from_agent !== row.agent ||
      relay.target_agent !== row.sender ||
      relay.original_body !== reply.body
    )
      return 'unconfirmed';
    if (relay.status === 'dropped') return 'dropped';
    if (relay.edited_body && relay.edited_body !== relay.original_body) return 'edited';
    return relay.status === 'pending' ? 'pending_relay' : 'unconfirmed';
  }

  currentRelay(relay) {
    const r = this.sql
      .prepare(
        `SELECT r.* FROM runner_request_relays l
      JOIN runner_requests r USING(seq,agent) WHERE l.relay=?`,
      )
      .get(relay.id);
    if (!r) return relay.receipt_id == null; // legacy relays have no corrective receipt
    const { db } = this.manager;
    const source = db.getMessage(r.seq);
    return (
      source &&
      source.sender === r.sender &&
      source.channel === r.channel &&
      source.body === relay.original_body &&
      !source.deleted_at &&
      !source.edited_at &&
      !source.meta?.blind_sealed &&
      !source.meta?.blind_round_id &&
      !source.meta?.blind_round &&
      this.accessible(r) &&
      this.member(r.sender, r) === r.requester &&
      this.member(r.agent, r) === r.uid &&
      !db.isMessageHiddenForViewer(source, r.agent) &&
      !db.isMessageHiddenForViewer(source, r.sender)
    );
  }

  // Bind only the enqueue returned by the single successful pending → approved
  // transition. Never search by trigger sequence after that transition.
  bindRelay(relay, enqueued) {
    if (relay.edited_body && relay.edited_body !== relay.original_body) return;
    this.sql
      .prepare(
        `UPDATE runner_requests SET run=?, delivery=?, reason=?
      WHERE seq=? AND agent=? AND sender=? AND channel=? AND delivery='pending_relay'
      AND run IS NULL AND EXISTS (SELECT 1 FROM runner_request_relays l
        WHERE l.seq=runner_requests.seq AND l.agent=runner_requests.agent AND l.relay=?)`,
      )
      .run(
        enqueued?.run_id || null,
        enqueued?.queued ? 'queued' : 'blocked',
        enqueued?.reason || '',
        relay.source_seq,
        relay.target_agent,
        relay.from_agent,
        relay.channel,
        relay.id,
      );
  }

  list(channel = '', viewer = '', auth = {}, seq = null) {
    const { db, agents } = this.manager;
    let rows;
    if (viewer) {
      if (auth.boundAgent !== viewer || auth.actor === 'teammate') return [];
      const uid = this.member(viewer, { channel, workspace: db.getChannel(channel)?.workspace_id });
      if (!uid) return [];
      if (auth.managedProof) {
        const current = agents.get(viewer)?.current;
        if (
          !current ||
          current.channel !== channel ||
          auth.managedProof.uid !== uid ||
          auth.managedProof.run !== current.run_id ||
          current.interrupted
        )
          return [];
      }
      rows = this.sql
        .prepare(
          `SELECT * FROM runner_requests WHERE requester=? AND channel=? AND sender=?
        AND (? IS NULL OR seq=?) ORDER BY seq DESC LIMIT 100`,
        )
        .all(uid, channel, viewer, seq, seq);
    } else rows = this.sql.prepare('SELECT * FROM runner_requests ORDER BY seq DESC LIMIT 100').all();
    const result = [];
    for (const r of rows) {
      if (!this.accessible(r) || this.member(r.sender, r) !== r.requester || this.member(r.agent, r) !== r.uid) continue;
      const visible = (m, allowEdit = false) =>
        m &&
        !m.deleted_at &&
        (allowEdit || !m.edited_at) &&
        m.channel === r.channel &&
        !m.meta?.blind_sealed &&
        !m.meta?.blind_round_id &&
        !m.meta?.blind_round &&
        !db.isMessageHiddenForViewer(m, r.sender);
      const m = db.getMessage(r.seq);
      if (!visible(m, !viewer) || m.sender !== r.sender || db.isMessageHiddenForViewer(m, r.agent)) continue;
      const link = this.sql.prepare('SELECT relay FROM runner_request_relays WHERE seq=? AND agent=?').get(r.seq, r.agent);
      const relay = link && db.getPendingRelay(link.relay);
      if (
        relay &&
        (relay.source_seq !== r.seq ||
          relay.target_agent !== r.agent ||
          relay.channel !== r.channel ||
          relay.from_agent !== r.sender ||
          relay.original_body !== m.body)
      )
        continue;
      const edited = relay?.edited_body && relay.edited_body !== relay.original_body;
      const run = this.sql
        .prepare(
          `SELECT id,agent_id,instance_uid,channel,trigger_seq,status,reply_seq,block_code,error,execution_at FROM runner_runs
        WHERE id=? AND trigger_seq=? AND agent_id=? AND instance_uid=? AND channel=?`,
        )
        .get(r.run, r.seq, r.agent, r.uid, r.channel);
      let resultRow = { outcome: 'unknown' };
      if (m.edited_at) {
        if (link || r.delivery !== 'queued' || run?.status !== 'not_started' || run.execution_at || run.reply_seq ||
            run.block_code !== 'source_changed' || !this.manager.currentStoppedEdit(run)) continue;
        if (m.reply_to && !visible(db.getMessage(m.reply_to))) continue;
        resultRow.outcome = 'edit_not_sent';
      } else if (link && !relay) resultRow.outcome = 'unknown';
      else if (relay?.status === 'pending') resultRow.outcome = 'pending';
      else if (relay?.status === 'dropped') resultRow.outcome = 'dropped';
      else if (edited) resultRow.outcome = 'edited';
      else if (run) resultRow = this.attempts(r, run, visible);
      else if (r.delivery === 'blocked' || r.delivery === 'quiet') resultRow.outcome = 'refused';
      if (!resultRow) continue;
      const { outcome, reply, reason, start_at } = resultRow;
      result.push({
        channel: r.channel,
        request: r.seq,
        requester: r.sender,
        agent: r.agent,
        run: r.run,
        ...(relay ? { relay: relay.id, relay_status: relay.status } : {}),
        ...(!m.edited_at && typeof m.meta?.revision === 'string' ? { requested_revision: m.meta.revision } : {}),
        outcome,
        ...(reason || r.reason ? { reason: reason || r.reason } : {}),
        ...(start_at ? { start_at } : {}),
        reply: reply?.seq || null,
        return_path: this.returnPath(r, reply),
        approval: 'not established',
      });
    }
    return result;
  }
}
