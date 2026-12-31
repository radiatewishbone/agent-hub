import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { blindVisibleSql, statusError } from './db.mjs';
import { startOf } from './runners/execution.mjs';
import { transcriptPrivacy } from './transcript-privacy.mjs';

const privacyDefaults = { redact: true, anonymise: false, paths: false, emails: false };
const defaults = { timestamps: true, replies: true, system: true, attachments: true, runs: true, tools: false, usage: false };

function options(sp) {
  for (const key of sp.keys()) {
    if (!['channel', 'workspace_id', 'format', ...Object.keys(defaults), ...Object.keys(privacyDefaults)].includes(key) || sp.getAll(key).length !== 1) {
      throw statusError(400, 'Invalid transcript parameters');
    }
  }
  const includes = { ...defaults, ...privacyDefaults };
  for (const key of Object.keys(includes)) {
    if (!sp.has(key)) continue;
    if (!['0', '1'].includes(sp.get(key))) throw statusError(400, 'Invalid transcript option');
    includes[key] = sp.get(key) === '1';
  }
  return includes;
}

const array = value => Array.isArray(value) ? value : [];
const str = value => typeof value === 'string' ? value : undefined;
function parse(value) {
  try { return JSON.parse(value) ?? {}; } catch { return {}; }
}

// Only deliberately selected, portable fields leave the room. Never spread
// message metadata, tool inputs, private thinking or provider sessions.
function message(row, includes, outputFor, meter) {
  const meta = parse(row.meta_json);
  const record = {
    seq: row.seq, sender: row.sender, type: row.kind, subject: row.subject || undefined,
    ...(meta.intent ? {intent:meta.intent} : {}),
    ...(row.delivery_mode ? { requested_mode: row.delivery_mode } : {}),
    ...(meta.progress && includes.tools ? {progress:meta.progress} : {}),
    ...(row.routing && row.routing!=='[]' ? {routing:JSON.parse(row.routing)} : {}),
    body: row.body, provider: str(meta.provider), model: str(meta.model),
    proposal_status: row.proposal_status || undefined,
  };
  if (record.routing) for (const d of record.routing) {
    if (!includes.timestamps) for (const k of ['read_at','applied_at','closed_at']) delete d[k];
    if (!includes.replies) delete d.parent;
  }
  if (includes.timestamps) {
    record.timestamp = row.created_at;
    if (row.edited_at) record.edited_at = row.edited_at;
  }
  if (includes.replies && row.reply_to != null) {
    if (row.parent_seq != null) record.reply_to = row.parent_seq;
    else record.reply_unavailable = true;
  }
  if (includes.attachments) {
    record.attachments = array(meta.attachments).filter(Boolean).map(a => ({
      id: str(a.id), filename: str(a.filename) || str(a.name) || 'attachment',
      size: Number.isSafeInteger(a.size) ? a.size : undefined,
    }));
    for (const file of array(parse(row.files_json))) {
      if (str(file)) record.attachments.push({ filename: file });
    }
    if (meta.screenshot) record.screenshot_count = Number.isSafeInteger(meta.screenshot_count) ? meta.screenshot_count : 1;
  }
  if (includes.tools) {
    const timeline = array(meta.timeline).filter(item => item?.type === 'tool');
    record.tools = (timeline.length ? timeline : array(meta.tools)).filter(Boolean).map(t => ({
      name: str(t.name), summary: str(t.summary), status: str(t.status), output: str(t.output),
    }));
    if (outputFor && str(meta.run_id)) {
      const data = outputFor.get(meta.run_id, row.seq, row.channel, row.sender);
      if (data?.output_json) {
        const output = parse(data.output_json);
        record.command_output = array(output.chunks).filter(c => str(c?.text)).map(c => ({
          id: str(c.id), tool: str(c.tool), stream: str(c.stream), text: c.text, timestamp: includes.timestamps ? str(c.at) : undefined,
        }));
        record.output_truncated = Boolean(output.truncated);
      }
    }
  }
  if (includes.usage) {
    const usage = meta.usage_live || {};
    const fields = { input_tokens: usage.inputTokens ?? meta.usage?.input_tokens, output_tokens: usage.outputTokens ?? meta.usage?.output_tokens,
      cached_tokens: usage.cachedTokens, cost_usd: meta.cost_usd ?? usage.costUsd };
    record.usage = Object.fromEntries(Object.entries(fields).filter(([, v]) => Number.isFinite(v)));
  }
  if (str(meta.run_id) && (meter || includes.usage)) {
    const rowData = meter?.get(meta.run_id, row.seq, row.channel, row.sender);
    if (includes.usage) record.executor = rowData?.executor ?? null;
    if (rowData?.accounting_json) {
      const a = parse(rowData.accounting_json);
      if (includes.tools) record.tool_coverage = { count: a.tools, families: a.families,
        shown: record.tools.length, truncated: record.tools.length < a.tools };
      if (includes.usage) {
        const usage = { ...a };
        delete usage.clientModels;
        delete usage.families;
        delete usage.tools;
        for (const [field, value] of Object.entries({ input_tokens: a.input, output_tokens: a.output, cached_tokens: a.cached, cost_usd: a.cost?.usd })) {
          if (value == null) delete record.usage[field];
        }
        record.accounting = { ...usage, adapter: rowData.adapter_version };
      }
    } else if (record.usage) record.accounting = { coverage: 'legacy-unknown' };
  }
  return record;
}

const RUN_TIMES = ['received_at', 'queued_at', 'eligible_at', 'execution_at', 'dispatched_at', 'first_response_at', 'published_at', 'completed_at'];

// When each managed agent was asked, what it waited for, when it started and how it ended. Runs are numbered here, so no
// internal id leaves the hub. A field that was never recorded is null: that is unknown, not zero.
function managedRuns(reader, channel, visible, params, scoped, replies) {
  const has = new Set(reader.prepare("SELECT name FROM pragma_table_info('runner_runs')").all().map(c => c.name));
  if (!has.has('queued_at')) return null;
  const col = name => has.has(name) ? 'r.' + name : 'NULL AS ' + name;
  const shown = seq => `EXISTS (SELECT 1 FROM messages x WHERE x.seq=${seq} AND x.channel=$channel AND ${visible('x')})`;
  const rows = reader.prepare(`SELECT r.id, r.agent_id, r.trigger_seq, r.reply_seq, r.status, r.hop, r.ended_at,
      ${['provider', 'block_code', 'error_kind', 'followup', 'waits_json', ...RUN_TIMES].map(col).join(', ')},
      (${shown('r.trigger_seq')} AND (r.reply_seq IS NULL OR ${shown('r.reply_seq')})) AS shown
    FROM runner_runs r WHERE r.channel=$channel ORDER BY r.rowid`).all(params);
  const numbers = new Map(rows.filter(r => r.shown).map((r, i) => [r.id, i + 1]));
  const place = reader.prepare('SELECT channel, trigger_seq FROM runner_runs WHERE id=?');
  const holder = id => {
    if (!id) return undefined;
    if (numbers.has(id)) return { run: numbers.get(id) };
    if (scoped) return { outside: 'not_visible' };
    const r = place.get(id);
    return { outside: !r ? 'unknown' : r.trigger_seq == null ? 'task' : r.channel !== channel ? 'other_room' : 'omitted' };
  };
  const approvals = !scoped && reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='runner_approvals'").get()
    && reader.prepare('SELECT created_at AS asked_at, decided_at, status FROM runner_approvals WHERE run_id=? ORDER BY created_at LIMIT 20');
  const lost = reader.prepare(`SELECT count(*) AS n FROM messages m WHERE m.channel=$channel AND ${visible('m')} AND json_valid(m.meta_json)
    AND json_extract(m.meta_json,'$.run_id') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM runner_runs r WHERE r.id=json_extract(m.meta_json,'$.run_id'))`).get(params).n;
  return {
    agents: [...new Set(rows.filter(r => r.shown).map(r => r.agent_id))],
    // Pruned runs, and ones whose request is not in this transcript, are counted so a gap cannot pass for "nothing happened".
    coverage: { exported: numbers.size, replies_without_run: lost, ...(scoped ? {} : { omitted: rows.length - numbers.size }) },
    list: rows.filter(r => r.shown).map(r => {
      const waits = r.waits_json == null ? null : array(parse(r.waits_json));
      r.completed_at ??= r.ended_at ?? null; // a restart records only the second
      const until = r.eligible_at ?? r.completed_at;
      return {
        run: numbers.get(r.id), agent: r.agent_id, provider: r.provider ?? null, ...(replies ? { trigger_seq: r.trigger_seq, reply_seq: r.reply_seq } : {}), hop: r.hop,
        outcome: r.status, ...(r.followup ? { followup: r.followup } : {}), start: startOf(r), reason: r.block_code || null, error_kind: r.error_kind || null,
        ...Object.fromEntries(RUN_TIMES.map(k => [k, r[k] ?? null])),
        waits: waits && waits.map((w, i) => ({ reason: str(w.reason), holder: holder(w.run), from: str(w.from), to: waits[i + 1]?.from ?? until ?? null })),
        ...(approvals ? { approvals: approvals.all(r.id) } : {}),
      };
    }),
  };
}

// Keep conversation text verbatim, including code fences and apparent headings.
function block(text) {
  let width = 3;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  return fence + '\n' + text + '\n' + fence + '\n';
}

// Message kinds and workspace names may be supplied by room clients.
const inline = value => String(value).replace(/[\r\n]+/g, ' ').replace(/[\\`*<>[\]#!|]/g, '\\$&');

function markdownHeader(h) {
  const people = h.participants.map(p => '- @' + p.id + ' (' + p.role + ')').join('\n');
  const enabled = Object.keys(h.includes).filter(k => h.includes[k]).join(', ') || 'none';
  return `# Room transcript — #${h.channel}

- Session: ${inline(h.workspace)}
- Exported: ${h.exported_at}
- Messages: ${h.message_count}
- Participants: ${h.participants.length}
${h.runs ? `- Managed runs: ${h.runs.length}. The JSON export has their queue and run timings\n` : ''}- Options: ${enabled}
- Exporting server: ${inline(h.implementation?.server || "unknown")} · build ${inline(h.implementation?.build || "unknown")} · accounting v${h.implementation?.accounting || "?"}

## Participants

${people}

## Conversation
`;
}

function markdown(m) {
  const title = ['#' + m.seq, '@' + m.sender, inline(m.type), m.timestamp && inline(m.timestamp)].filter(Boolean).join(' · ');
  let text = '\n### ' + title + '\n\n';
  if (m.reply_to) text += '> Replying to #' + m.reply_to + '\n\n';
  if (m.reply_unavailable) text += '> Replying to an unavailable message\n\n';
  const details = [m.provider, m.model, m.proposal_status, m.edited_at && 'Edited ' + m.edited_at].filter(Boolean);
  if (details.length) text += details.map(inline).join(' · ') + '\n\n';
  if (m.subject) text += '**Subject** ' + inline(m.subject) + '\n\n';
  if (m.intent) text += 'Intent: ' + inline(m.intent) + '\n\n';
  text += block(m.body);
  if (m.progress) text += '\nProgress\n\n' + block(m.progress);
  for (const d of m.routing||[]) text += '\n' + inline(`${d.mode}: ${d.actual} (proposed ${d.proposed}; ${d.reason})`) + '\n';
  for (const a of m.attachments || []) {
    const ref = [a.filename, a.id, a.size != null && a.size + ' bytes'].filter(Boolean);
    text += '\n- **Attachment** ' + ref.map(inline).join(' · ') + '\n';
  }
  if (m.screenshot_count) text += '\nScreenshots: ' + m.screenshot_count + '\n';
  for (const tool of m.tools || []) text += '\nTool\n\n' + block([tool.name, tool.status, tool.summary, tool.output].filter(Boolean).join('\n'));
  for (const c of m.command_output || []) text += '\nCommand output\n\n' + block([c.timestamp, c.tool, c.stream, c.text].filter(Boolean).join('\n'));
  if (m.output_truncated) text += '\nCommand output truncated at source.\n';
  if (m.tool_coverage) text += `- Tool executions: ${m.tool_coverage.count}; shown: ${m.tool_coverage.shown}\n`;
  if ('executor' in m) text += `- Executor: ${inline(m.executor || 'unknown')}\n`;
  if (m.accounting) text += `- Coverage: ${m.accounting.coverage}; calls: ${m.accounting.calls ?? 'unknown'}; cost: ${m.accounting.cost?.source ?? 'unknown'}\n`;
  const usage = Object.entries(m.usage || {}).map(([key, value]) => key === 'cost_usd' ? '$' + value + ' USD' : value + ' ' + key.replace('_', ' '));
  if (usage.length) text += '\n**Usage** ' + usage.join(' · ') + '\n';
  return text;
}

function markdownReport(report) {
  const enabled = ['anonymise', 'paths', 'emails'].filter(k => report[k]).join(', ') || 'none';
  const counts = Object.entries(report.categories).map(([name, count]) => '- ' + name + ': ' + count);
  return [
    '', '## Redaction report', '',
    'Policy: ' + report.policy, 'Credential redaction: ' + (report.enabled ? 'on' : 'off'),
    'Additional filters: ' + enabled, 'Replacements: ' + report.replacements, '', ...counts, '',
  ].join('\n');
}

async function* render(header, rows, outputFor, json, privacy, meter) {
  yield json ? JSON.stringify(header).slice(0, -1) + ',"messages":[\n' : markdownHeader(header);
  let count = 0;
  for (const row of rows) {
    const m = privacy.message(message(row, header.includes, outputFor, meter));
    yield json ? (count ? ',\n' : '') + JSON.stringify(m) : markdown(m);
    if (++count % 64 === 0) await setImmediate();
  }
  if (count !== header.message_count) throw new Error('Incomplete transcript');
  yield json ? '\n],"redaction":' + JSON.stringify(privacy.report) + '}\n' : markdownReport(privacy.report);
}

export async function exportTranscript(db, c, headers, implementation) {
  const { sp, boundAgent, res } = c;
  const channel = sp.get('channel');
  const format = sp.get('format') ?? 'md';
  const { redact, anonymise, paths, emails, ...includes } = options(sp);
  if (!/^[a-z0-9_-]{1,64}$/.test(channel || '') || channel === 'all' || !['md', 'json', 'preview'].includes(format)) {
    throw statusError(400, 'Choose one channel and a valid transcript format');
  }
  if (includes.tools) c.requireOwner('Only the room owner can export command output');
  if (boundAgent) {
    db.assertAgentAllowed(boundAgent, channel);
    if (!db.isAgentAllowedInChannel(channel, boundAgent)) throw statusError(403, 'Channel access denied');
  }
  // A separate WAL reader keeps edits, replies, deletions and counts consistent
  // without holding a transaction on the connection serving the live room.
  const reader = new DatabaseSync(db.dbPath, { readOnly: true });
  try {
    reader.exec('BEGIN');
    const workspace = reader.prepare('SELECT w.id, w.name FROM channels c JOIN workspaces w ON w.id=c.workspace_id WHERE c.name=?').get(channel);
    if (!workspace || (sp.has('workspace_id') && sp.get('workspace_id') !== workspace.id)) throw statusError(404, 'Channel not found');
    const scoped = boundAgent && !db.isOwnerOrSystemViewer(boundAgent);
    const visible = alias => [
      alias + '.deleted_at IS NULL',
      scoped && `(${alias}.sender = $viewer OR ${blindVisibleSql(alias)})`,
      !includes.system && `${alias}.sender <> 'system' AND ${alias}.kind NOT IN ('system','status')`,
    ].filter(Boolean).join(' AND ');
    const params = { $channel: channel, ...(scoped ? { $viewer: boundAgent } : {}) };
    const where = `m.channel = $channel AND ${visible('m')}`;
    const people = reader.prepare(`SELECT m.sender, count(*) AS n,
        max(CASE WHEN json_valid(m.meta_json) THEN json_extract(m.meta_json, '$.human_teammate') = 1 END) AS teammate
      FROM messages m WHERE ${where} GROUP BY m.sender ORDER BY min(m.seq)`).all(params);
    const header = {
      implementation: { ...implementation, role: 'exporter' }, schema: 'agent-hub/channel-transcript/v1', channel, workspace: workspace.name, workspace_id: workspace.id,
      exported_at: new Date().toISOString(), message_count: people.reduce((n, p) => n + p.n, 0),
      participant_count: people.length,
      // No task text, target, actor, ids or evidence in a shareable transcript.
      ...(!scoped && includes.usage ? {task_status: reader.prepare(`SELECT json_extract(doc,'$.status') AS state,
        count(*) AS count FROM tasks WHERE channel=? GROUP BY state`).all(channel)} : {}),
      participants: people.map(({ sender: id, teammate }) => ({
        id, role: id === 'system' ? 'system' : teammate || db.isOwnerOrSystemViewer(id) ? 'human' : 'agent',
      })),
      includes,
    };
    if (format === 'preview') return { message_count: header.message_count, participant_count: header.participant_count };
    const rows = reader.prepare(`SELECT m.seq,m.sender,m.channel,m.kind,m.subject,m.body,m.meta_json,m.files_json,
      m.created_at,m.edited_at,m.proposal_status,m.delivery_mode,m.reply_to,p.seq AS parent_seq,
      (SELECT json_group_array(json_object('policy',r.policy,'mode',r.mode,'intent',r.intent,'actual',r.actual,
        'proposed',r.proposed,'reason',r.reason,'retired',m.edited_at IS NULL AND r.retired_run IS NOT NULL,'correction',r.correction,'inbox',r.inbox,'waiter',r.waiter,
        'read_at',CASE WHEN m.edited_at IS NULL THEN r.read_at END,'applied_at',CASE WHEN m.edited_at IS NULL THEN r.applied_at END,'closed_at',CASE WHEN m.edited_at IS NULL THEN r.closed_at END,
        'parent',q.seq${anonymise ? '' : ", 'agent',r.agent"})) FROM routing_log r
        LEFT JOIN messages q ON q.seq=r.parent AND q.channel=m.channel AND ${visible('q')}
        WHERE r.seq=m.seq AND r.channel=m.channel) AS routing
      FROM messages m LEFT JOIN messages p ON p.seq=m.reply_to AND p.channel=m.channel AND ${visible('p')}
      WHERE ${where} ORDER BY m.seq`);
    const outputFor = includes.tools && reader.prepare("SELECT 1 FROM pragma_table_info('runner_runs') WHERE name='output_json'").get()
      ? reader.prepare('SELECT output_json FROM runner_runs WHERE id=? AND reply_seq=? AND channel=? AND agent_id=?') : null;
    const runs = includes.runs && includes.timestamps && reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='runner_runs'").get()
      ? managedRuns(reader, channel, visible, params, scoped, includes.replies) : null;
    const quiet = (runs?.agents || []).filter(id => !header.participants.some(p => p.id === id)).map(id => ({ id }));
    const privacy = transcriptPrivacy({ redact, anonymise, paths, emails }, [...header.participants, ...quiet]);
    privacy.header(header);
    if (runs) Object.assign(header, { run_coverage: runs.coverage, runs: runs.list.map(r => ({ ...r, agent: privacy.participant(r.agent) })) });
    const filename = header.channel === channel && !anonymise ? channel : 'transcript';
    const json = format === 'json';
    const stamp = header.exported_at.replace(/[-:]/g, '').slice(0, 15);
    res.writeHead(200, { ...headers, 'Cache-Control': 'no-store',
      'Content-Type': (json ? 'application/json' : 'text/markdown') + '; charset=utf-8',
      'Content-Disposition': `attachment; filename="agent-hub-${filename}-${stamp}.${format}"`,
    });
    const columns = (includes.usage || includes.tools) && reader.prepare("PRAGMA table_info('runner_runs')").all().map(c => c.name);
    const meter = columns && columns.includes('accounting_json')
      ? reader.prepare(`SELECT accounting_json,adapter_version${columns.includes('executor') ? ',executor' : ''}
          FROM runner_runs WHERE id=? AND reply_seq=? AND channel=? AND agent_id=?`) : null;
    await pipeline(render(header, rows.iterate(params), outputFor, json, privacy, meter), res);
  } catch (err) {
    if (!res.headersSent) throw err;
    res.destroy();
  } finally {
    reader.close();
  }
}
