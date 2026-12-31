// The link records provenance only. The task specification and its grants stay
// independent of chat, including edits or decisions that happen after a handoff.
import { createHash } from 'node:crypto';
import { statusError } from './db.mjs';
import { redactSecrets } from './public/assets/redact.js';

const stamp = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const position = (value) => {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw statusError(400, 'Expected a message number');
  return Number(value);
};
const visible = `m.deleted_at IS NULL AND m.kind IN ('chat','proposal','handoff')
  AND CASE WHEN json_valid(m.meta_json) THEN
    json_extract(m.meta_json,'$.private') IS NOT 1 AND json_extract(m.meta_json,'$.managed_notice') IS NOT 1 AND
    json_extract(m.meta_json,'$.blind_sealed') IS NOT 1 AND json_type(m.meta_json,'$.blind_round') IS NULL AND
    json_type(m.meta_json,'$.blind_round_id') IS NULL ELSE 0 END`;

function linked(link) {
  return {
    seq: link.seq,
    stamp: stamp([link.message, link.seq, link.version, link.seen]),
    revision: link.revision,
    changed: link.version !== link.seen,
    unavailable: !link.visible,
    status: link.visible ? link.status : 'unavailable',
  };
}

export function taskSource(db, task, detail = false) {
  const row = db._stmt(`SELECT s.*, (${visible}) AS visible,
      COALESCE(m.proposal_status, CASE m.kind WHEN 'proposal' THEN 'pending' ELSE m.kind END) AS status
    FROM task_sources s LEFT JOIN messages m ON m.seq=s.seq AND m.id=s.message AND m.channel=?
    WHERE s.task=?`).get(task.channel, task.id);
  if (!row) return null;
  const result = linked(row);
  if (detail && result.changed) {
    const updates = db._stmt(`SELECT seq,at,note FROM task_events
      WHERE task=? AND seq>? AND action='source-changed' ORDER BY seq LIMIT 21`).all(task.id, row.seen);
    result.changes = updates.slice(0, 20);
    result.more = updates.length > 20;
  }
  return result;
}

function message(db, channel, seq) {
  return db._stmt(`SELECT m.id,m.seq,m.channel,m.body,m.subject,m.sender,m.kind,m.edited_at,
    m.proposal_status,m.proposal_decision_note,m.proposal_decided_by,m.proposal_decided_at,m.meta_json
    FROM messages m WHERE m.channel=? AND m.seq=? AND ${visible}`).get(channel, seq);
}

export function sourcePage(db, args) {
  const rows = args.source_seq != null ? [{ seq: position(args.source_seq) }] :
    db._stmt(`SELECT m.seq FROM messages m WHERE m.channel=? AND m.seq<? AND m.kind='proposal'
      AND (m.proposal_status IS NULL OR m.proposal_status='pending') AND ${visible}
      AND NOT EXISTS (SELECT 1 FROM task_sources s WHERE s.seq=m.seq) ORDER BY m.seq DESC LIMIT 11`)
      .all(args.channel, args.before == null ? Number.MAX_SAFE_INTEGER : position(args.before));
  const sources = rows.slice(0, 10).map(({ seq }) => {
    const m = message(db, args.channel, seq);
    if (!m) throw statusError(404, 'Source unavailable');
    const link = db._stmt('SELECT * FROM task_sources WHERE seq=? AND message=?').get(seq, m.id);
    return {
      seq, stamp: link ? linked(link).stamp : stamp(m),
      kind: m.kind, sender: m.sender, subject: redactSecrets(m.subject || ''),
      body: redactSecrets(m.body).slice(0, 8000), truncated: m.body.length > 8000,
      status: m.proposal_status || (m.kind === 'proposal' ? 'pending' : m.kind),
      decision_note: redactSecrets(m.proposal_decision_note || ''),
      ...(link && { task_id: link.task }),
    };
  });
  return { sources, next_before: rows.length > 10 ? sources.at(-1).seq : null };
}

// Called under the same immediate transaction as the task event and its receipt.
export function recordSource(db, task, action, source) {
  if (!Number.isSafeInteger(source?.seq) || source.seq < 1 || typeof source.stamp !== 'string')
    throw statusError(400, 'Inspect the message first');
  const stale = () => statusError(409, 'Source changed or already linked. Refresh Tasks.');
  if (action === 'ack-source') {
    const current = taskSource(db, task, true);
    if (!current?.changed || current.seq !== source.seq || current.stamp !== source.stamp) throw stale();
    db._stmt('UPDATE task_sources SET seen=? WHERE task=?').run(current.changes.at(-1).seq, task.id);
    return;
  }
  const m = message(db, task.channel, source.seq);
  if (!m || stamp(m) !== source.stamp || task.source_seq) throw stale();
  const { changes } = db._stmt('INSERT INTO task_sources(task,message,seq,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING')
    .run(task.id, m.id, m.seq, task.revision);
  if (!changes) throw stale();
  task.source_seq = source.seq;
}
