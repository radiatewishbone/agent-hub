import { createHash } from 'node:crypto';
import { statusError } from './db.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 22);
const filters = ['sender', 'kind', 'pinned', 'query', 'before_seq', 'reply_to', 'mentions_for'];

export const COMPACT_FIELDS = ['seq', 'sender', 'kind', 'reply_to', 'preview', 'body', 'truncated', 'screenshots'];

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
  if (boundAgent !== me || !id || !db._stmt('SELECT 1 FROM participant_tokens WHERE id=? AND agent_id=? AND revoked_at IS NULL').get(id, me)) {
    throw statusError(403, 'Resume needs a current scoped credential');
  }
  const reader = 'token:' + id;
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
  const members = db.getChannelRoster(channel);
  const agents = db.listAgents().filter((a) => db.isAgentAllowedInChannel(channel, a.id, { roster: members }));
  const roster = agents.map((a) => ({ id: a.id, role: a.role, member: members.members.includes(a.id) }));
  const rosterId = digest([members.restricted, roster, agents.map((a) => a.metadata.instance_uid)]);
  const withBody = fields?.includes('body');
  const textLimit = withBody ? 2000 : 240;
  const limit = Math.min(withBody ? 20 : 50, Math.max(1, Number.isSafeInteger(args.limit) ? args.limit : 20));
  const select = {
    ...where, channel, viewer: me, limit: limit + 1,
    // Filter broadcasts before LIMIT so they cannot displace the next eligible row or its lookahead.
    include_broadcast_mentions: !where.mentions_for ||
      db.isAgentAllowedInChannel(channel, where.mentions_for, { isBroadcastAll: true, roster: members }),
    exclude_sender: waiting || targeted ? me : null, delivered_for: targeted ? me : null,
  };
  // Without a position a wait goes on after the read mark, and a read gives the newest page.
  const parts = args.cursor == null ? [] : String(args.cursor).split('.');
  let since = parts.length ? Number(parts[0]) : (args.since_seq ?? (waiting ? db.getChannelCursor(me, channel) : null));
  let older = false;
  if (!Number.isSafeInteger(since) || since < 0) {
    const newest = db.readMessages(select);
    older = newest.length > limit;
    since = older ? newest[0].seq : 0;
  }
  since = Math.min(since, db.getLatestSeq());
  const revision = db.channelReadRevision(channel);
  const scope = [channel, room.workspace_id, room.created_at, me, db.currentInstanceUid(me), targeted, where];
  if (fields) scope.push(fields);
  if (reader) scope.push(reader);
  const cursor = (seq, roster, rev) => `${seq}.${digest([scope, seq, roster, rev])}.${roster}.${rev}`;
  // A cursor from other options or another instance still says how far this reader was.
  const refresh = parts.length > 0 && args.cursor !== cursor(since, parts[2], Number(parts[3]));
  const changed = parts.length ? db.changedMessages(channel, Number(parts[3]) || 0, since, me) : [];
  const page = db.readMessages({ ...select, since_seq: since });
  const messages = page.slice(0, limit).map(({ seq, sender, kind, body, reply_to, meta }) => ({
    seq, sender, kind, ...(reply_to ? { reply_to } : {}),
    [withBody ? 'body' : 'preview']: body.slice(0, textLimit).replace(/[\uD800-\uDBFF]$/, ''), truncated: body.length > textLimit,
    ...(meta.screenshot ? { screenshots: meta.screenshot_count || 1 } : {}),
  }));
  if (fields) {
    for (const message of messages) {
      for (const key of Object.keys(message)) if (!fields.includes(key)) delete message[key];
    }
  }
  const latest = messages.length ? page[messages.length - 1].seq : since;
  return {
    you: me, latest_seq: latest, cursor: cursor(latest, rosterId, revision), has_more: page.length > limit,
    ...(older ? { older } : {}), ...(refresh ? { refresh } : {}), ...(changed.length ? { changed } : {}),
    ...(refresh || parts[2] !== rosterId ? { roster, restricted: members.restricted } : {}),
    count: messages.length, messages,
  };
}

export async function compactWait(ctx, args, me, channel, timeoutMs) {
  const page = compactPage(ctx, args, me, channel, true);
  if (page.count || page.refresh || page.changed || ((args.cursor || args.resume) && page.roster)) return { ...page, woke: true };
  const event = await ctx.waitForMessages({
    agent: me, channel, since_seq: page.latest_seq, mentions_only: args.mentions_only !== false,
    readRevision: ctx.db.channelReadRevision(channel), timeoutMs, signal: ctx.signal,
  });
  // Recheck the current scope and page rather than forwarding the wake-up payload.
  const next = compactPage(ctx, { ...args, since_seq: undefined, cursor: page.cursor }, me, channel, true);
  if (event.aborted) return { ...page, aborted: true, woke: false };
  const woke = Boolean(next.count || next.roster || next.changed);
  return { ...page, ...next, woke, timeout: !woke && Boolean(event.timeout) };
}
