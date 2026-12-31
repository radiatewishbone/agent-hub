import { createHash } from 'node:crypto';
import { statusError } from './db.mjs';
import { routingMeta } from './routing.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 22);
const refresh = () => ({ refresh: true, messages: [], count: 0, has_more: false });
const filters = ['sender', 'kind', 'pinned', 'query', 'before_seq', 'reply_to', 'mentions_for'];

export const COMPACT_FIELDS = ['seq', 'sender', 'kind', 'reply_to', 'preview', 'body', 'truncated', 'screenshots', 'intent', 'revision'];

function projection(fields) {
  if (fields === undefined) return null;
  if (!Array.isArray(fields) || !fields.length || fields.length > COMPACT_FIELDS.length ||
      COMPACT_FIELDS.filter(key => fields.includes(key)).length !== fields.length) {
    throw statusError(400, 'Choose unique compact fields from: ' + COMPACT_FIELDS.join(', '));
  }
  const preview = fields.includes('preview');
  const body = fields.includes('body');
  if (preview && body) throw statusError(400, 'Choose either preview or body in compact fields');
  return COMPACT_FIELDS.filter(key => key === 'seq' || fields.includes(key) || (key === 'truncated' && (preview || body)));
}

export function compactPage(ctx, args, me, channel, waiting = false) {
  if (args.resume === undefined || args.resume === false) return selectPage(ctx.db, args, me, channel, waiting);
  if (args.resume !== true || args.since_seq != null || filters.some(key => args[key] != null)) {
    throw statusError(400, 'Resume requires compact: true without search filters or since_seq');
  }
  const { db, boundAgent, authCtx } = ctx;
  const id = authCtx?.tokenId;
  const proof = authCtx?.managedProof;
  if (proof) {
    const state = ctx.runtime.runner?.agents.get(me);
    const turn = state?.current;
    if (waiting || boundAgent !== me || state?.deleted || !turn || turn.interrupted || ctx.signal?.aborted ||
        turn.channel !== channel || turn.run_id !== proof.run || turn.msg.seq !== proof.parent ||
        proof.uid !== state.config.uid || proof.uid !== db.currentInstanceUid(me))
      throw statusError(403, 'Resume reads need the active managed turn in its own room');
  } else if (boundAgent !== me || !id ||
      !db._stmt('SELECT 1 FROM participant_tokens WHERE id=? AND agent_id=? AND revoked_at IS NULL').get(id, me)) {
    throw statusError(403, 'Resume needs a current scoped credential');
  }
  const reader = proof ? 'managed:' + me : 'token:' + id;
  return db.compactDelivery(reader, channel, args.cursor, cursor =>
    selectPage(db, { ...args, cursor }, me, channel, true, reader));
}

// A cursor is a position, never an access grant or a shared read acknowledgement.
function selectPage(db, args, me, channel, waiting, reader) {
  if (!me || !channel || args.channel === '*' || typeof args.channel !== 'string' || !args.channel.trim()) {
    throw statusError(400, 'Compact reads need an agent and one room');
  }
  db.assertAgentAllowed(me, channel);
  const room = db.getChannel(channel);
  if (!room || room.archived || (args.workspace_id && args.workspace_id !== room.workspace_id)) {
    throw statusError(404, 'Room unavailable');
  }
  if (waiting && filters.some((key) => args[key] != null)) throw statusError(400, 'Use hub_read for search filters');
  if (args.cursor != null && args.since_seq != null) throw statusError(400, 'Choose cursor or since_seq');
  const fields = projection(args.fields);
  const targeted = waiting ? args.mentions_only !== false : args.mentions_only === true;
  const where = Object.fromEntries(filters.map((key) => [key, args[key] ?? null]));
  const parts = args.cursor == null ? [] : String(args.cursor).split('.');
  const since = parts.length ? Number(parts[0]) : (args.since_seq ?? 0);
  if (!Number.isSafeInteger(since) || since < 0) return refresh();
  const anchor = since ? db.getMessage(since) : null;
  if (since && (!anchor || anchor.channel !== channel || anchor.deleted_at || db.isMessageHiddenForViewer(anchor, me))) return refresh();

  const scope = [channel, room.workspace_id, room.created_at, db.channelReadRevision(channel), me, db.currentInstanceUid(me), targeted, where];
  if (fields) scope.push(fields);
  if (reader) scope.push(reader);
  const cursor = (seq, id, roster) => `${seq}.${digest([scope, seq, id, roster])}.${roster}`;
  if (parts.length && (parts.length !== 3 || args.cursor !== cursor(since, anchor?.id, parts[2]))) return refresh();

  const members = db.getChannelRoster(channel);
  const agents = db.listAgents().filter((a) => db.isAgentAllowedInChannel(channel, a.id, { roster: members }));
  const roster = agents.map((a) => ({ id: a.id, role: a.role, member: members.members.includes(a.id) }));
  const rosterId = digest([members.restricted, roster, agents.map((a) => a.metadata.instance_uid)]);
  const withBody = fields?.includes('body');
  const textLimit = withBody ? 2000 : 240;
  const limit = Math.min(withBody ? 20 : 50, Math.max(1, Number.isSafeInteger(args.limit) ? args.limit : 20));
  const page = db.readMessages({
    ...where, channel, viewer: me, since_seq: since, limit: limit + 1,
    // Filter broadcasts before LIMIT so they cannot displace the next eligible row or its lookahead.
    include_broadcast_mentions: !where.mentions_for ||
      db.isAgentAllowedInChannel(channel, where.mentions_for, { isBroadcastAll: true, roster: members }),
    exclude_sender: waiting || targeted ? me : null, delivered_for: targeted ? me : null,
  });
  const messages = page.slice(0, limit).map(({ seq, sender, kind, body, reply_to, meta }) => ({
    seq, sender, kind, ...routingMeta({ intent: meta.intent, revision: meta.revision }), ...(reply_to ? { reply_to } : {}),
    [withBody ? 'body' : 'preview']: body.slice(0, textLimit).replace(/[\uD800-\uDBFF]$/, ''), truncated: body.length > textLimit,
    ...(meta.screenshot ? { screenshots: meta.screenshot_count || 1 } : {}),
  }));
  if (fields) {
    for (const message of messages) {
      for (const key of Object.keys(message)) if (!fields.includes(key)) delete message[key];
    }
  }
  const last = messages.length ? page[messages.length - 1] : anchor;
  const latest = last?.seq ?? 0;
  return {
    you: me, latest_seq: latest, cursor: cursor(latest, last?.id, rosterId), has_more: page.length > limit,
    ...(parts[2] !== rosterId ? { roster, restricted: members.restricted } : {}),
    count: messages.length, messages,
  };
}

export async function compactWait(ctx, args, me, channel, timeoutMs) {
  const page = compactPage(ctx, args, me, channel, true);
  if (page.refresh || page.count || ((args.cursor || args.resume) && page.roster)) return { ...page, woke: !page.refresh };
  const event = await ctx.waitForMessages({
    agent: me, channel, since_seq: page.latest_seq, mentions_only: args.mentions_only !== false,
    readRevision: ctx.db.channelReadRevision(channel), timeoutMs, signal: ctx.signal,
  });
  // Recheck the current scope and page rather than forwarding the wake-up payload.
  const next = compactPage(ctx, { ...args, since_seq: undefined, cursor: page.cursor }, me, channel, true);
  if (next.refresh || event.removed) return { ...refresh(), woke: false };
  if (event.aborted) return { ...page, aborted: true, woke: false };
  const woke = Boolean(next.count || next.roster);
  return { ...page, ...next, woke, timeout: !woke && Boolean(event.timeout) };
}
