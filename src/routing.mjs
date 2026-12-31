import { createHash } from 'node:crypto';
import { statusError } from './db.mjs';

export const INTENTS = ['action', 'question', 'finding', 'review', 'progress', 'information', 'acknowledgement'];
const POLICY = 'receipt-v1';
const revision = (m) =>
  createHash('sha256')
    .update(JSON.stringify([m.id, m.channel, m.edited_at, m.subject, m.body, m.meta.revision]))
    .digest('hex');
const available = (m, ch) => m && m.channel === ch && !m.deleted_at && !m.meta.blind_sealed;
const direct = (m) =>
  m.kind === 'chat' &&
  !m.subject &&
  !m.files.length &&
  !m.ack_required &&
  !m.edited_at &&
  !m.proposal_status &&
  !m.meta.blind_round_id &&
  !m.meta.compare &&
  !m.meta.attachments &&
  !m.meta.screenshot &&
  !m.meta.mention_all &&
  !m.mentions.length &&
  m.to.length === 1;
const plain = m => direct(m) && !m.meta.revision;

// No caller-provided meta is authoritative. Only the in-process managed executor
// can supply a turn identity; delivery must match BOTH original instances.
export function routingMeta(args) {
  const { intent, revision: rev, terminal } = args;
  const conflict = Object.keys(args).some(
    (k) => !['body', 'channel', 'to', 'from', 'agent', 'kind', 'intent', 'reply_to', 'terminal'].includes(k),
  );
  return {
    ...(intent && args.wake === false ? { quiet: true } : {}),
    ...(INTENTS.includes(intent) ? { intent } : {}),
    ...(typeof rev === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(rev) ? { revision: rev } : {}),
    ...(terminal === true ? { terminal: true } : {}),
    ...(intent === 'acknowledgement' && conflict ? { routing_conflict: true } : {}),
  };
}

export class Routing {
  constructor(db) {
    this.db = db;
    this.failures = 0;
    this.mode = 'off';
    try {
      this.mode = this.sql('SELECT mode FROM routing_modes ORDER BY id DESC LIMIT 1').get()?.mode || 'off';
    } catch {
      this.failures++;
    }
    if (!this.modes().includes(this.mode)) this.mode = 'off';
  }
  sql(query) {
    return this.db._stmt(query);
  }
  modes() {
    return ['off', 'shadow'];
  }
  setMode(mode) {
    if (!this.modes().includes(mode)) throw statusError(400, 'Unavailable routing mode');
    this.sql('INSERT INTO routing_modes(mode,at) VALUES (?,?)').run(mode, new Date().toISOString());
    this.mode = mode;
    this.sql('DELETE FROM routing_modes WHERE id <= (SELECT max(id)-100 FROM routing_modes)').run();
    return { mode };
  }
  candidate(m, proof, runner, uid) {
    if (
      !proof?.run ||
      !proof.uid ||
      proof.parent !== m.reply_to ||
      !m.meta.terminal ||
      m.body !== 'Received.' ||
      m.meta.intent !== 'acknowledgement' ||
      !plain(m) ||
      m.meta.routing_conflict
    )
      return false;
    const current = runner.agents.get(m.sender)?.current;
    if (
      !current ||
      proof.run !== current.run_id ||
      current.msg.seq !== m.reply_to ||
      current.channel !== m.channel ||
      proof.uid !== this.db.currentInstanceUid(m.sender) ||
      !m.delivered_to.some((d) => d.uid === uid)
    )
      return false;
    const p = this.db.getMessage(m.reply_to);
    if (
      !available(p, m.channel) ||
      p.id !== current.msg.id ||
      !plain(p) ||
      p.sender !== m.to[0] ||
      p.to[0] !== m.sender ||
      p.meta.intent !== 'acknowledgement' ||
      p.meta.terminal ||
      p.meta.routing_conflict ||
      !p.delivered_to.some((d) => d.uid === proof.uid)
    )
      return false;
    const prev = this.sql('SELECT sender_uid, actual FROM routing_log WHERE seq=? AND uid=?').get(p.seq, proof.uid);
    return prev?.sender_uid === uid && prev.actual === 'queued';
  }
  requestScope(m) {
    const uid = m.sender === this.db.defaultHuman ? 'local-owner' : this.db.currentInstanceUid(m.sender);
    const channel = this.db.getChannel(m.channel);
    return uid && channel && !channel.archived ? JSON.stringify([m.sender, uid, channel.workspace_id]) : null;
  }
  // Diagnostic errors never retry admission or drop the established path.
  record(m, proof, runner, { wake, deliveries, waiters, bus, auto }) {
    if (this.mode === 'off' || m.meta.blind_sealed) return;
    try {
      const parent = proof?.parent ?? m.meta.trigger_seq ?? m.reply_to;
      const ids = new Set([...m.delivered_to.map((d) => d.agent), ...deliveries.map((d) => d.agent), ...waiters]);
      for (const agent of ids) {
        const uid = runner?.agents.get(agent)?.config.uid;
        if (!uid || uid !== this.db.currentInstanceUid(agent) || !this.db.isAgentAllowedInChannel(m.channel, agent)) continue;
        const result = deliveries.find((d) => d.agent === agent);
        const inbox = m.delivered_to.some((d) => d.agent === agent && d.uid === uid);
        const actual = result?.status || (wake || !inbox ? 'not_targeted' : 'quiet');
        const proposed = actual === 'queued' && this.candidate(m, proof, runner, uid) ? 'quiet' : actual;
        const reason =
          proposed !== actual
            ? 'terminal_receipt'
            : !wake
              ? inbox ? 'explicit_quiet' : 'waiter_only'
              : result?.reason ||
                (m.meta.auto_notify_targets
                  ? 'auto_notify'
                  : m.to.includes(agent)
                    ? 'target'
                    : m.meta.mention_all
                      ? 'broadcast'
                      : m.mentions.includes(agent)
                        ? 'mention'
                        : 'role_or_channel');
        const external = bus.some((d) => (d.agent || d) === agent) ? 'bus' : auto.find((d) => d.agent === agent)?.status || null;
        this.sql(
          `INSERT OR IGNORE INTO routing_log(channel,seq,parent,root,agent,uid,sender_uid,intent,policy,mode,actual,proposed,reason,inbox,waiter,external,revision,request_scope)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          m.channel,
          m.seq,
          parent,
          m.reply_to || m.seq,
          agent,
          uid,
          proof?.uid || null,
          m.meta.intent || null,
          POLICY,
          this.mode,
          actual,
          proposed,
          reason,
          +inbox,
          +waiters.has(agent),
          external,
          revision(m),
          this.requestScope(m),
        );
      }
      this.sql('DELETE FROM routing_log WHERE id <= (SELECT max(id)-10000 FROM routing_log)').run();
    } catch {
      this.failures++;
    }
  }
  noteRead(messages, proof) {
    if (this.mode === 'off' || !proof?.uid) return;
    try {
      const at = new Date().toISOString();
      for (const m of messages)
        this.sql('UPDATE routing_log SET read_at=? WHERE seq=? AND uid=? AND read_at IS NULL AND revision=?').run(
          at,
          m.seq,
          proof.uid,
          revision(m),
        );
    } catch {
      this.failures++;
    }
  }
  scoped(channel, seq, viewer) {
    if (!Number.isSafeInteger(seq) || seq <= 0 || !channel) return [];
    const message = this.db.getMessage(seq);
    if (!available(message, channel) || !viewer || this.db.isMessageHiddenForViewer(message, viewer)) return [];
    try {
      return this.rows(channel, seq).map((d) => ({
        agent: d.agent,
        seq: d.seq,
        actual: d.actual,
        proposed: d.proposed,
        mode: d.mode,
        intent: d.intent,
        reason: d.reason,
        policy: d.policy,
        inbox: d.inbox,
        waiter: d.waiter,
        changed: d.changed,
        former: d.reclaimed,
        ...(d.changed
          ? {}
          : { read: d.read_at || undefined, applied: d.applied_at || undefined, closed: d.closed_at || undefined,
            ...(d.retired_run ? { retired: true } : {}) }),
      }));
    } catch {
      this.failures++;
      return [];
    }
  }
  rows(channel = '', seq = 0) {
    const list = seq
      ? this.sql('SELECT * FROM routing_log WHERE channel=? AND seq=? ORDER BY id LIMIT 100').all(channel, seq)
      : this.sql('SELECT * FROM routing_log ORDER BY id DESC LIMIT 100').all();
    return list.flatMap((row) => {
      const m = this.db.getMessage(row.seq);
      if (!available(m, row.channel)) return [];
      for (const k of ['parent', 'root']) if (row[k] && !available(this.db.getMessage(row[k]), row.channel)) row[k] = null;
      row.scopeCurrent = Boolean(
        row.request_scope && row.request_scope === this.requestScope(m) &&
        this.db.isAgentAllowedInChannel(row.channel, m.sender) && this.db.isAgentAllowedInChannel(row.channel, row.agent) &&
        !m.meta.blind_round_id && !m.meta.blind_round && !m.meta.managed_notice && m.sender !== 'system',
      );
      delete row.request_scope;
      delete row.sender_uid;
      row.changed = revision(m) !== row.revision;
      row.artifact = m.meta.revision || null;
      row.decision = m.kind === 'decision' || row.intent === 'review';
      if (row.intent === 'review' && m.meta.terminal && m.body === 'PASS' && direct(m) &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.artifact)) {
        row.terminalPass = true;
        row.appliedElsewhere = !row.applied_at && Boolean(this.sql(
          'SELECT 1 FROM routing_passes WHERE channel=? AND revision=?',
        ).get(row.channel, row.artifact));
      }
      row.reclaimed = this.db.currentInstanceUid(row.agent) !== row.uid;
      return [row];
    });
  }
  correctionMeta(m) {
    const meta = { ...m.meta, intent: 'action', owner_request: true };
    for (const key of ['overrides', 'turn_overrides', 'priority', 'manual_wake', 'relay_approved']) delete meta[key];
    return meta;
  }
  currentCorrection(relay, uid) {
    const row = this.rows(relay.channel, relay.source_seq).find((r) => r.id === relay.receipt_id);
    if (!row?.scopeCurrent || row.changed || row.reclaimed || row.uid !== uid ||
        row.correction !== 'pending_relay' || row.agent !== relay.target_agent)
      return false;
    const { attempts, recoverable } = this.evidence(row);
    if (row.actual === 'queued' ? !recoverable : attempts > 0) return false;
    const m = this.db.getMessage(row.seq);
    return m.sender === relay.from_agent && m.body === relay.original_body;
  }
  evidence(row) {
    const runs = this.sql(
      `SELECT execution_at,reply_seq,status,error,block_code,source_json FROM runner_runs
      WHERE instance_uid=? AND trigger_seq=? AND channel=?`,
    ).all(row.uid, row.seq, row.channel);
    // Only an upstream restart marker proves the previous assignment never ran.
    // A missing/pruned run, cancellation, approval or interruption is not proof.
    const recoverable =
      runs.length > 0 &&
      runs.every((r) => {
        if (r.execution_at || r.status !== 'not_started' || r.error !== 'hub restarted before it started' ||
            r.block_code === 'queue_edited') return false;
        if (r.source_json == null) return true;
        try {
          return JSON.parse(r.source_json).every((source) => Number.isSafeInteger(source.seq) && !source.queueEdit);
        } catch {
          return false;
        }
      });
    return {
      recoverable,
      requestable: row.scopeCurrent && !row.changed && !row.reclaimed && !row.correction &&
        (row.actual === 'queued' ? recoverable : row.actual === 'quiet' && Boolean(row.inbox) && !runs.length),
      starts: runs.filter((x) => x.execution_at).length,
      replies: runs.filter((x) => x.reply_seq).length,
      attempts: runs.length,
    };
  }
  // A terminal PASS can stand in for exactly one queued copy. Never classify
  // prose or suppress a follow-up. The owner still has to apply this receipt.
  retirable(row, runner) {
    if (this.mode !== 'shadow' || row.actual !== 'queued' || !row.terminalPass || row.appliedElsewhere || !row.read_at ||
        row.applied_at || row.correction || !row.scopeCurrent || row.changed || row.reclaimed ||
        !row.parent || row.parent !== row.root) return;
    const { channel, seq, uid, agent } = row;
    const st = runner?.agents?.get(agent);
    if (!st || runner.closed || st.deleted || st.config.uid !== uid) return;
    const m = this.db.getMessage(seq);
    const p = this.db.getMessage(row.parent);
    if (!direct(p) || m.delivery_mode !== 'queue' ||
        !m.meta.scoped_token || !p.meta.scoped_token || p.meta.intent !== 'action' || p.reply_to ||
        p.meta.revision !== row.artifact || p.sender !== agent || p.to[0] !== m.sender || m.to[0] !== agent ||
        !row.inbox || m.delivered_to.length !== 1 || p.delivered_to.length !== 1) return;
    const ask = this.rows(channel, p.seq).find(r => r.agent === m.sender);
    if (!ask?.scopeCurrent || ask.changed || ask.reclaimed || !ask.inbox ||
        this.sql('SELECT 1 FROM messages WHERE channel=? AND seq>? AND seq<>? LIMIT 1').get(channel, p.seq, seq)) return;
    const runs = this.sql('SELECT id FROM runner_runs WHERE instance_uid=? AND channel=? AND trigger_seq=?').all(uid, channel, seq);
    if (runs.length !== 1) return;
    const run = runner.store.getRun(runs[0].id);
    const item = st.queue.find(q => q.run.id === run.id);
    if (!item || item.mode !== 'queue' || item.overrides || item.carriedBy || item.msg.id !== m.id ||
        run.status !== 'queued' || run.execution_at || run.block_code || run.followup || run.joined_run ||
        run.outside || !runner.ticketSource(run)) return;
    return run.id;
  }
  apply(row, runner, run = null) {
    const db = this.db.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.rows(row.channel, row.seq).find(r => r.id === row.id);
      if (!current?.scopeCurrent || current.changed || current.reclaimed || current.revision !== row.revision ||
          (run && this.retirable(current, runner) !== run)) throw statusError(409, 'Review changed before application');
      // This small key survives receipt pruning and new requests for the same patch.
      if (current.terminalPass && !this.sql('INSERT OR IGNORE INTO routing_passes(channel, revision) VALUES (?,?)')
        .run(row.channel, current.artifact).changes) throw statusError(409, 'PASS already applied for this revision');
      const at = new Date().toISOString();
      const marked = this.sql('UPDATE routing_log SET applied_at=?, retired_run=? WHERE id=? AND applied_at IS NULL')
        .run(at, run, row.id);
      if (!marked.changes) throw statusError(409, 'Could not mark the receipt');
      if (run) {
        const stopped = runner.store.updateRun(run, {
          status: 'cancelled', error: 'Review applied by owner', block_code: 'review_applied', ended_at: at,
        });
        if (stopped?.status !== 'cancelled' || stopped.block_code !== 'review_applied')
          throw statusError(409, 'Could not retire the waiting copy');
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  ownerAction({ operation, channel, seq, uid, revision: expected, run }, runner) {
    if (!Number.isSafeInteger(seq) || seq <= 0 || typeof channel !== 'string' || typeof uid !== 'string')
      throw statusError(400, 'Select a routing receipt');
    const row = this.rows(channel, seq).find((d) => d.uid === uid);
    if (!row || row.changed || row.revision !== expected || row.reclaimed || !this.db.isAgentAllowedInChannel(channel, row.agent))
      throw statusError(409, 'Receipt changed or unavailable');
    if (operation === 'consume') {
      if (run && row.retired_run === run) return { ok: true, duplicate: true };
      if (!run || this.retirable(row, runner) !== run) throw statusError(409, 'No matching waiting review');
      runner.removeQueuedTurn(row.agent, run, () => this.apply(row, runner, run));
      return { ok: true };
    }
    if (operation === 'apply' || operation === 'close') {
      if (!row.decision || !row.scopeCurrent) throw statusError(409, 'Decision unavailable');
      if (operation === 'apply') {
        if (!row.applied_at) this.apply(row, runner);
      } else {
        if (!row.applied_at) throw statusError(409, 'Apply this revision first');
        this.sql('UPDATE routing_log SET closed_at=coalesce(closed_at,?) WHERE id=?').run(new Date().toISOString(), row.id);
      }
      return { ok: true };
    }
    const m = this.db.getMessage(seq);
    const evidence = this.evidence(row);
    if (
      operation !== 'request' ||
      !['quiet', 'queued'].includes(row.actual) ||
      (row.actual === 'quiet' && !row.inbox) ||
      !runner ||
      !row.scopeCurrent ||
      runner.agents.get(row.agent)?.config.uid !== uid
    ) {
      throw statusError(409, 'Only eligible quiet or unstarted work can be requested');
    }
    if (!evidence.requestable) return { duplicate: true };
    // Never replay sender overrides as an owner. Retain all admission gates.
    if (!this.sql("UPDATE routing_log SET correction='checking' WHERE id=? AND correction IS NULL").run(row.id).changes)
      return { duplicate: true };
    let result;
    try {
      result = runner.wakeAgent(row.agent, { ...m, meta: this.correctionMeta(m) }, row.id);
    } catch (err) {
      if (this.evidence(row).attempts === evidence.attempts)
        this.sql('UPDATE routing_log SET correction=NULL WHERE id=?').run(row.id);
      throw err;
    }
    this.sql('UPDATE routing_log SET correction=? WHERE id=?').run(result.ok ? result.status || 'queued' : null, row.id);
    if (result.ok) {
      const delivery = { agent: row.agent, status: result.status || 'queued', relay_id: result.relay_id };
      try {
        runner.requests.record(m, [delivery], new Map([[row.agent, result.run_id]]), true);
      } catch {
        this.failures++;
      }
    }
    return result;
  }
  summary(runner) {
    let rows = [];
    let audit = [];
    try {
      rows = this.rows();
      if (runner) for (const r of rows) Object.assign(r, this.evidence(r), { retirable: this.retirable(r, runner) });
      audit = this.sql('SELECT mode,at FROM routing_modes ORDER BY id DESC LIMIT 10').all();
    } catch {
      this.failures++;
    }
    return { mode: this.mode, modes: this.modes(), failures: this.failures, rows, audit };
  }
}
