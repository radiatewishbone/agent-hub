// SQLite persistence for managed agents (additive tables only; backward-compatible with older hubs).
import { defaultLane, initialWait } from './execution.mjs';
import { Telemetry } from './telemetry.mjs';
import crypto from 'node:crypto';
import { nowIso } from '../config.mjs';
import { buildSafeFtsQuery, searchTerms } from '../db.mjs';

const MAX_EVENT_BYTES = 128 * 1024;
const MAX_APPROVAL_BYTES = 2 * 1024 * 1024;
const RUN_COLS = [
  "id, agent_id, instance_uid, channel, trigger_seq, reply_seq, status, hop, session_id, model, ",
  "error_kind, cost_usd, json_extract(accounting_json, '$.cost.source') AS cost_source, input_tokens, output_tokens, cached_tokens, context_used, context_window, ",
  "completed_at, block_code, received_at, queued_at, eligible_at, execution_at, dispatched_at, first_response_at, published_at, provider, adapter_version, ",
  "checkpoint_before, checkpoint_after, error, started_at, ended_at, followup, joined_run, ",
  "CASE WHEN diff_json != '' THEN 1 ELSE 0 END AS has_diff, ",
  "CASE WHEN output_json != '' THEN 1 ELSE 0 END AS has_output, ",
  "CASE WHEN timeline_json != '' THEN 1 ELSE 0 END AS has_timeline",
].join('');
const JOB_COLS =
  'id, name, command, args_json, cwd, restart_policy, interval_sec, auto_start, status, pid, last_exit_code, restart_count, last_started_at, last_stopped_at, created_by, created_at, updated_at';
const RUN_PATCH_COLS = [
  'completed_at', 'block_code', 'source_json', 'accounting_json', 'eligible_at', 'execution_at', 'dispatched_at', 'waits_json', 'first_response_at', 'published_at', 'adapter_version', 'executor',
  'reply_seq', 'status', 'session_id', 'cost_usd', 'error', 'ended_at', 'diff_json', 'output_json',
  'input_tokens', 'output_tokens', 'cached_tokens', 'context_used', 'context_window', 'timeline_json',
  'checkpoint_before', 'checkpoint_after', 'model', 'error_kind', 'cwd', 'followup', 'joined_run',
];
const WAIT_PATCH_COLS = ['notice_seq', 'account', 'label', 'opens_at', 'start_at', 'status', 'attempts', 'run_id', 'carry_json'];
const JOB_PATCH_COLS = [
  'name', 'command', 'args_json', 'cwd', 'restart_policy', 'interval_sec', 'auto_start', 'status',
  'pid', 'last_exit_code', 'restart_count', 'logs_json', 'last_started_at', 'last_stopped_at',
];
const USAGE_AGG =
  'COALESCE(SUM(cost_usd), 0) AS spent_usd, SUM(runs) AS runs, COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens';

const EXTRA_COLUMNS = [
  ['runner_runs', ['completed_at', 'block_code', 'received_at', 'queued_at', 'eligible_at', 'execution_at', 'dispatched_at', 'waits_json', 'first_response_at', 'published_at', 'source_json', 'accounting_json', 'provider', 'adapter_version', 'executor'], 'TEXT'],
  ['runner_sessions', ['reported_context_json', 'context_reading_json', 'context_revision', 'source_stamp', 'recovery_json', 'review_epoch'], "TEXT NOT NULL DEFAULT ''"],
  ['runner_runs', ['instance_uid', 'diff_json', 'output_json', 'timeline_json', 'checkpoint_before', 'checkpoint_after', 'model', 'error_kind', 'cwd'], "TEXT NOT NULL DEFAULT ''"],
  // A message that came while its agent was busy: what became of it (waiting, handed, read, late), and the run that took it in.
  ['runner_runs', ['followup', 'joined_run'], "TEXT NOT NULL DEFAULT ''"],
  ['runner_runs', ['input_tokens', 'output_tokens', 'cached_tokens', 'context_used', 'context_window'], 'INTEGER NOT NULL DEFAULT 0'],
  ['runner_approvals', ['instance_uid', 'expires_at'], "TEXT NOT NULL DEFAULT ''"],
  ['runner_approvals', ['protected'], 'INTEGER NOT NULL DEFAULT 0'],
  // A turn for somebody on Slack, Discord or GitHub, which has no part in the agent's own conversation in the room.
  ['runner_runs', ['outside'], 'INTEGER NOT NULL DEFAULT 0'],
  ['agent_memory', ['archived_at', 'restart_window', 'restart_review', 'restart_epoch'], "TEXT NOT NULL DEFAULT ''"],
  ['agent_memory', ['owner_uid'], "TEXT NOT NULL DEFAULT ''"],
  ['agent_memory', ['scope'], "TEXT NOT NULL DEFAULT 'private'"],
];

const SESSIONS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS runner_sessions (
  instance_uid TEXT NOT NULL, channel_id TEXT NOT NULL DEFAULT '', agent_id TEXT NOT NULL,
  provider TEXT NOT NULL, session_id TEXT NOT NULL, prompt_hash TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL, PRIMARY KEY (instance_uid, channel_id)
);`;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS runner_agents (
    id TEXT PRIMARY KEY, config_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  ${SESSIONS_TABLE_DDL}
  CREATE INDEX IF NOT EXISTS idx_runner_sessions_uid ON runner_sessions(instance_uid);
  CREATE TABLE IF NOT EXISTS runner_turn_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_runner_turn_events_run ON runner_turn_events(run_id, seq);
  CREATE TABLE IF NOT EXISTS runner_runs (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, channel TEXT NOT NULL, trigger_seq INTEGER, reply_seq INTEGER,
    status TEXT NOT NULL, hop INTEGER NOT NULL DEFAULT 0, session_id TEXT NOT NULL DEFAULT '',
    cost_usd REAL NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runner_runs_agent ON runner_runs(agent_id, started_at);
  CREATE INDEX IF NOT EXISTS idx_runner_runs_trigger ON runner_runs(trigger_seq);
  CREATE INDEX IF NOT EXISTS idx_runner_runs_reply ON runner_runs(reply_seq);
  CREATE TABLE IF NOT EXISTS runner_approvals (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, reply_seq INTEGER,
    tool_name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', input_json TEXT NOT NULL DEFAULT '{}',
    reason TEXT NOT NULL DEFAULT '', can_always INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, decided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runner_approvals_status ON runner_approvals(status, created_at);
  CREATE TABLE IF NOT EXISTS agent_memory (
    id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_memory_agent ON agent_memory(agent_id, id);
  CREATE TABLE IF NOT EXISTS runner_keys (
    name TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runner_approval_rules (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL DEFAULT '*', tool_name TEXT NOT NULL, pattern TEXT NOT NULL,
    cwd_prefix TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_runner_rules_agent ON runner_approval_rules(agent_id, tool_name);
  CREATE TABLE IF NOT EXISTS runner_jobs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL, args_json TEXT NOT NULL DEFAULT '[]',
    cwd TEXT NOT NULL DEFAULT '', restart_policy TEXT NOT NULL DEFAULT 'on-failure',
    interval_sec INTEGER NOT NULL DEFAULT 0, auto_start INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'stopped', pid INTEGER, last_exit_code INTEGER,
    restart_count INTEGER NOT NULL DEFAULT 0, logs_json TEXT NOT NULL DEFAULT '[]', last_started_at TEXT,
    last_stopped_at TEXT, created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runner_workflows (
    id TEXT PRIMARY KEY, spec_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runner_plan_limits (
    account TEXT PRIMARY KEY, reading_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runner_limit_waits (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, instance_uid TEXT NOT NULL, channel TEXT NOT NULL,
    trigger_seq INTEGER NOT NULL, notice_seq INTEGER, hop INTEGER NOT NULL DEFAULT 0, account TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '', opens_at TEXT, start_at TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    run_id TEXT NOT NULL DEFAULT '', carry_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_runner_limit_waits_open ON runner_limit_waits(status, instance_uid);
`;

const clamp = (val, min, max, fallback) => Math.max(min, Math.min(Number(val) || fallback, max));

function parse(s, fallback) {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
}

export class RunnerStore {
  constructor(hubDb, env) {
    this.env = env;
    this.hub = hubDb;
    this.db = hubDb.db;
    this.migrate();
    this.telemetry = new Telemetry(this.db);
    this.db.exec(`CREATE TABLE IF NOT EXISTS runner_open_turns (
        run TEXT PRIMARY KEY, agent TEXT NOT NULL, provider TEXT NOT NULL, folder TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_history ON runner_runs(channel, trigger_seq);
      CREATE INDEX IF NOT EXISTS runs_agent_history ON runner_runs(agent_id, channel)`);
    // Older writers INSERT four positional values. Preserve that shape and
    // couple the extra evidence to deletion even on an offline SQLite copy.
    this.db.exec(`CREATE TABLE IF NOT EXISTS runner_effects (
        run TEXT PRIMARY KEY, resources TEXT NOT NULL, effects INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS runner_turn_accounts(run TEXT PRIMARY KEY, account TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS runner_turn_accounts_cleanup AFTER DELETE ON runner_open_turns
        BEGIN DELETE FROM runner_turn_accounts WHERE run=OLD.run; END;
      CREATE TRIGGER IF NOT EXISTS runner_effects_cleanup AFTER DELETE ON runner_open_turns
        BEGIN DELETE FROM runner_effects WHERE run=OLD.run; END;`);
    if (!this.hub.recordRunnerUsage) return;
    // Only recover v2 runs with actual samples. Never infer a historical budget.
    for (const row of this.#all(`SELECT * FROM runner_runs WHERE execution_at IS NOT NULL AND ended_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM runner_budget_receipts WHERE run_id=runner_runs.id)
        AND (accounting_json IS NOT NULL OR EXISTS (SELECT 1 FROM runner_meter WHERE run_id=runner_runs.id))`)) {
      const summary = row.accounting_json ? JSON.parse(row.accounting_json) : this.telemetry.summary(row.id);
      this.settle(row, summary, row.status === 'done');
    }
  }

  #get(sql, ...p) { return this.db.prepare(sql).get(...p); }
  #all(sql, ...p) { return this.db.prepare(sql).all(...p); }
  #run(sql, ...p) { return this.db.prepare(sql).run(...p); }
  #deleteBy(table, col, val) { return this.#run(`DELETE FROM ${table} WHERE ${col} = ?`, val).changes > 0; }

  releaseTurn(run) {
    const {changes} = this.db.prepare('DELETE FROM runner_open_turns WHERE run=?').run(run);
    if (!changes && this.db.prepare('SELECT 1 FROM runner_open_turns WHERE run=?').get(run)) {
      throw new Error('Hold still present');
    }
  }

  reserveTurn(run,agent,provider,folder,resources,account) {
    if (account === 'default') account = defaultLane(this.env);
    this.db.exec('SAVEPOINT reserve_turn');
    try {
      const held = this.db.prepare('INSERT INTO runner_open_turns VALUES (?,?,?,?)').run(run,agent,provider,folder);
      if (!held.changes) throw new Error('Could not reserve provider capacity');
      const saved = this.db.prepare('INSERT INTO runner_effects(run,resources) VALUES (?,?)').run(run,JSON.stringify(resources));
      if (!saved.changes) throw new Error('Could not reserve workspace');
      if (account && !this.db.prepare('INSERT INTO runner_turn_accounts(run,account) VALUES (?,?)').run(run,account).changes) {
        throw new Error('Could not reserve account');
      }
      this.db.exec('RELEASE reserve_turn');
    } catch (err) {
      this.db.exec('ROLLBACK TO reserve_turn; RELEASE reserve_turn');
      throw err;
    }
  }

  #insert(table, row, { conflict = '', update = [] } = {}) {
    const cols = Object.keys(row);
    const tail = conflict ? ` ON CONFLICT(${conflict}) DO UPDATE SET ${update.map((c) => `${c} = excluded.${c}`).join(', ')}` : '';
    return this.#run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})${tail}`, ...Object.values(row));
  }

  #patchRow(table, id, allowed, patch, { touchUpdatedAt = false, mapVal = null } = {}) {
    const sets = touchUpdatedAt ? ['updated_at = ?'] : [];
    const vals = touchUpdatedAt ? [nowIso()] : [];
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        sets.push(`${k} = ?`);
        vals.push(mapVal ? mapVal(k, patch[k]) : patch[k]);
      }
    }
    if (sets.length) this.#run(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
  }

  #getRunJson(id, col, fallback) {
    const r = this.#get(`SELECT ${col} FROM runner_runs WHERE id = ?`, id);
    return r ? parse(r[col], fallback) : undefined;
  }

  migrate() {
    const cols = this.#all('PRAGMA table_info(runner_sessions)');
    if (cols.length && !cols.some((c) => c.name === 'instance_uid')) {
      this.db.exec('DROP TABLE runner_sessions;');
    } else if (cols.length && !cols.some((c) => c.name === 'channel_id')) {
      this.db.exec(`
        BEGIN;
        ALTER TABLE runner_sessions RENAME TO runner_sessions_v2_legacy;
        ${SESSIONS_TABLE_DDL}
        INSERT INTO runner_sessions (instance_uid, channel_id, agent_id, provider, session_id, prompt_hash, updated_at)
        SELECT instance_uid, '', agent_id, provider, session_id, prompt_hash, updated_at FROM runner_sessions_v2_legacy;
        DROP TABLE runner_sessions_v2_legacy;
        COMMIT;
      `);
    }
    this.db.exec(SCHEMA_SQL);
    this.hub.ensureRunnerBudgets?.();
    for (const [table, names, def] of EXTRA_COLUMNS) {
      for (const col of names) this.hub.addColumnIfMissing(table, col, def);
    }
    // A revoke then restore (even within one timestamp) invalidates an
    // outstanding preview/plan. Don't mutate the task or message epochs.
    for (const [table, operations, where] of [
      ['channel_members', ['INSERT','UPDATE','DELETE'], 'channel_id=ROW.channel'],
      ['channels', ['UPDATE OF members_restricted,archived,workspace_id'], 'channel_id=ROW.name'],
      ['workspaces', ['UPDATE OF archived'], 'channel_id IN (SELECT name FROM channels WHERE workspace_id=ROW.id)'],
      ['claims', ['INSERT','UPDATE','DELETE'], 'channel_id IN (SELECT name FROM channels WHERE workspace_id=ROW.workspace_id)'],
    ]) {
      if (!this.#get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",table)) continue;
      for (const op of operations) {
        const condition = where.replace('ROW.',op === 'DELETE' ? 'OLD.' : 'NEW.');
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS review_epoch_${table}_${op.split(' ')[0]} AFTER ${op} ON ${table}
          BEGIN UPDATE runner_sessions SET review_epoch=lower(hex(randomblob(16))) WHERE ${condition}; END`);
        const markerCondition = condition.replace('channel_id', "json_extract(tags_json,'$[1]')");
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS restart_epoch_${table}_${op.split(' ')[0]} AFTER ${op} ON ${table}
          BEGIN UPDATE agent_memory SET restart_epoch=lower(hex(randomblob(16)))
          WHERE source='compaction' AND archived_at='' AND json_valid(tags_json) AND ${markerCondition}; END`);
      }
    }
    // Existing opaque provider threads cannot prove which edits they saw.
    this.#run("UPDATE runner_sessions SET source_stamp='legacy' WHERE source_stamp=''");
    this.#run("UPDATE runner_sessions SET context_revision = lower(hex(randomblob(16))) WHERE context_revision = ''");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_pending_restart ON agent_memory(owner_uid) WHERE source='compaction' AND archived_at='';
      CREATE INDEX IF NOT EXISTS idx_agent_memory_owner ON agent_memory(owner_uid, id);
      CREATE INDEX IF NOT EXISTS idx_runner_runs_uid ON runner_runs(instance_uid, started_at);
      CREATE INDEX IF NOT EXISTS idx_runner_runs_joined ON runner_runs(joined_run) WHERE joined_run != '';
    `);
    this.memoryFts = this.hub.memoryFts;
    const ts = nowIso();
    // A question without a deadline is still open: the AI ended its turn with it.
    this.#run("UPDATE runner_approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND NOT (tool_name = 'AskUserQuestion' AND expires_at = '' AND run_id IN (SELECT id FROM runner_runs WHERE status = 'done'))", ts);
    const stopped = new Date().toISOString();
    this.#run("UPDATE runner_runs SET status = 'not_started', ended_at = ?, completed_at = ?, error = 'hub restarted before it started' WHERE status = 'queued'", stopped, stopped);
    this.#run("UPDATE runner_runs SET status = 'interrupted', ended_at = ?, error = 'hub restarted mid-run; check its work before retrying' WHERE status IN ('running','awaiting_approval')", ts);
    this.#run("UPDATE runner_jobs SET status = 'interrupted', pid = NULL, last_stopped_at = ? WHERE status IN ('running','scheduled')", ts);
  }

  // ---------------- Agent configs & API keys ----------------

  listAgentConfigs() {
    return this.#all('SELECT config_json FROM runner_agents ORDER BY id ASC').map((r) => parse(r.config_json, null)).filter(Boolean);
  }

  getAgentConfig(id) {
    const r = this.#get('SELECT config_json FROM runner_agents WHERE id = ?', id);
    return r ? parse(r.config_json, null) : null;
  }

  saveAgentConfig(config) {
    const ts = nowIso();
    this.#insert('runner_agents', { id: config.id, config_json: JSON.stringify(config), created_at: ts, updated_at: ts }, {
      conflict: 'id', update: ['config_json', 'updated_at'],
    });
    return this.getAgentConfig(config.id);
  }

  deleteAgentConfig(id, uid = '') {
    if (uid) {
      this.#run('DELETE FROM runner_sessions WHERE instance_uid = ?', uid);
      this.#run('DELETE FROM runner_limit_waits WHERE instance_uid = ?', uid);
    }
    return this.#deleteBy('runner_agents', 'id', id);
  }

  listKeys() { return this.#all('SELECT name, provider, label, created_at, updated_at FROM runner_keys ORDER BY name'); }

  recordKey(name, { provider = '', label = '' } = {}) {
    const ts = nowIso();
    this.#insert('runner_keys', { name, provider: String(provider).slice(0, 40), label: String(label).slice(0, 80), created_at: ts, updated_at: ts }, {
      conflict: 'name', update: ['provider', 'label', 'updated_at'],
    });
  }

  forgetKey(name) { return this.#deleteBy('runner_keys', 'name', name); }

  // ---------------- Provider sessions ----------------

  getSession(uid, channelId = '') {
    const ch = String(channelId || '');
    const row = !ch
      ? this.#get('SELECT * FROM runner_sessions WHERE instance_uid = ? ORDER BY updated_at DESC LIMIT 1', uid)
      : this.#get('SELECT * FROM runner_sessions WHERE instance_uid = ? AND channel_id = ?', uid, ch)
        || (ch === 'general' && this.#get("SELECT * FROM runner_sessions WHERE instance_uid = ? AND channel_id = ''", uid));
    return row ? { ...row, reportedContext: parse(row.reported_context_json, null), reading: parse(row.context_reading_json, null) } : null;
  }

  listSessions(uid) { return this.#all('SELECT * FROM runner_sessions WHERE instance_uid = ? ORDER BY updated_at DESC', uid); }

  setSession(uid, agentId, provider, sessionId, promptHash = '', channelId = '', reportedContext = null, revision = crypto.randomUUID(), sourceStamp = null) {
    this.#insert('runner_sessions', {
      instance_uid: uid, channel_id: String(channelId || ''), agent_id: agentId,
      provider, session_id: sessionId, prompt_hash: promptHash, updated_at: nowIso(),
      reported_context_json: reportedContext?.sessionId === sessionId ? JSON.stringify(reportedContext) : '',
      context_reading_json: '', context_revision: revision, source_stamp: sourceStamp || '', recovery_json: '',
    }, { conflict: 'instance_uid, channel_id', update: ['provider', 'session_id', 'prompt_hash', 'updated_at', 'reported_context_json', 'context_reading_json', 'context_revision', 'source_stamp', 'recovery_json'] });
  }

  // Rotate before a turn starts, even if it is later cancelled or the process exits.
  // A provider capacity can survive a new turn, but never a model or context change.
  invalidateContext(uid, channel = null, turnRevision = null) {
    this.#run(`UPDATE runner_sessions SET context_reading_json = '',
        context_revision = coalesce(?, lower(hex(randomblob(16)))),
        reported_context_json = CASE WHEN ? IS NULL THEN '' ELSE reported_context_json END
      WHERE instance_uid = ? AND (? IS NULL OR channel_id = ? OR (channel_id = '' AND ? = 'general'))
        AND (? IS NULL OR recovery_json='')`,
    turnRevision, turnRevision, uid, channel, channel, channel, turnRevision);
  }

  finishSessionTurn(uid, channel, sessionId, revision, reading) {
    this.#run(`UPDATE runner_sessions SET context_reading_json = ?, context_revision = ?, updated_at = ?
      WHERE instance_uid = ? AND channel_id = ? AND session_id = ? AND context_revision = ?`,
    JSON.stringify(reading), crypto.randomUUID(), nowIso(), uid, channel, sessionId, revision);
  }

  bindSources(uid, channel, revision, stamp) {
    this.#run('UPDATE runner_sessions SET source_stamp=? WHERE instance_uid=? AND channel_id=? AND context_revision=?',
      stamp, uid, channel, revision);
  }

  stageRecovery(saved, json) {
    if (saved.marker) {
      const epoch = json ? saved.review_epoch : crypto.randomUUID();
      const result = this.#run(`UPDATE agent_memory SET restart_review=?,restart_epoch=? WHERE id=? AND owner_uid=?
        AND archived_at='' AND restart_review=? AND restart_epoch=?`, json, epoch, saved.marker, saved.instance_uid,
      saved.recovery_json, saved.review_epoch);
      if (!result.changes) throw new Error('Restart changed');
      saved.recovery_json = json;
      saved.review_epoch = epoch;
      return;
    }
    const result = this.#run(`UPDATE runner_sessions SET recovery_json=? WHERE instance_uid=? AND channel_id=?
      AND context_revision=? AND recovery_json=?`, json, saved.instance_uid, saved.channel_id, saved.context_revision, saved.recovery_json);
    if (!result.changes) throw new Error('Session changed');
    saved.recovery_json = json;
    if (!json) {
      saved.review_epoch = crypto.randomUUID();
      this.#run('UPDATE runner_sessions SET review_epoch=? WHERE instance_uid=? AND channel_id=?',
        saved.review_epoch, saved.instance_uid, saved.channel_id);
    }
  }

  continuation(uid, channel, workspace) {
    return this.#get(`SELECT id,restart_window,restart_review,restart_epoch FROM agent_memory WHERE owner_uid=? AND scope='private'
      AND source='compaction' AND tags_json=? AND archived_at='' ORDER BY id DESC LIMIT 1`,
    uid, JSON.stringify(['continuation-v1', channel, workspace]));
  }

  // Review identity only. Never create a resumable provider session from a marker.
  pendingRestart(uid, channel, workspace) {
    const marker = this.continuation(uid,channel,workspace);
    if (!marker) return null;
    return { marker:marker.id, instance_uid:uid, context_revision:`pending:${marker.id}`,
      reading:{...parse(marker.restart_window,null), usage_live:null}, recovery_json:marker.restart_review, review_epoch:marker.restart_epoch };
  }

  // Caller owns BEGIN IMMEDIATE and has checked the session revision.
  commitRestart(channel, memory, window) {
    const uid = memory.owner_uid;
    this.#run(`DELETE FROM agent_memory WHERE owner_uid=? AND source='compaction' AND tags_json=?`,
      uid, JSON.stringify(memory.tags));
    const note = this.addMemory(memory);
    if (!note?.id) throw new Error('Could not save the session note');
    this.#run('UPDATE agent_memory SET restart_window=? WHERE id=?', JSON.stringify(window || null), note.id);
    this.clearSession(uid, channel);
    return note;
  }

  // A channel restart is one operation, even when it includes several agents.
  compactSessions(channel, plans) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const notes = [];
      for (const { revision, memory, validate, window } of plans) {
        const uid = memory.owner_uid;
        const current = this.getSession(uid, channel);
        if (!current?.session_id || current.context_revision !== revision || current.recovery_json || !validate(current)) {
          this.db.exec('ROLLBACK');
          return null;
        }
        const note = this.commitRestart(channel, memory, window);
        notes.push(note);
      }
      this.db.exec('COMMIT');
      return notes;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  resetSession(uid, channel) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.clearSession(uid, channel);
      this.#run(`UPDATE agent_memory SET archived_at=? WHERE owner_uid=? AND scope='private'
        AND source='compaction' AND archived_at='' AND json_extract(tags_json,'$[0]')='continuation-v1'
        AND (? IS NULL OR json_extract(tags_json,'$[1]')=?)`, nowIso(), uid, channel, channel);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  clearSession(uid, channelId = null) {
    if (channelId != null && String(channelId) !== '') {
      const ch = String(channelId);
      this.#run('DELETE FROM runner_sessions WHERE instance_uid = ? AND channel_id = ?', uid, ch);
      if (ch === 'general') this.#run("DELETE FROM runner_sessions WHERE instance_uid = ? AND channel_id = ''", uid);
      return;
    }
    this.#run('DELETE FROM runner_sessions WHERE instance_uid = ?', uid);
  }

  renameSessionChannel(fromChannel, toChannel) {
    if (fromChannel && toChannel && fromChannel !== toChannel) {
      this.#run('UPDATE OR REPLACE runner_sessions SET channel_id = ?, updated_at = ?, context_revision = lower(hex(randomblob(16))) WHERE channel_id = ?', String(toChannel), nowIso(), String(fromChannel));
      this.#run('UPDATE runner_limit_waits SET channel = ? WHERE channel = ?', String(toChannel), String(fromChannel));
    }
  }

  deleteSessionChannel(channel) {
    if (!channel) return;
    this.#run('DELETE FROM runner_sessions WHERE channel_id = ?', String(channel));
    this.#run('DELETE FROM runner_limit_waits WHERE channel = ?', String(channel));
  }

  // ---------------- Plan limits, and turns that wait for one to reset ----------------

  listPlanLimits() { return this.#all('SELECT account, reading_json FROM runner_plan_limits').map((r) => [r.account, parse(r.reading_json, null)]); }
  savePlanLimits(account, reading) {
    if (!reading) return this.#deleteBy('runner_plan_limits', 'account', account);
    return this.#insert('runner_plan_limits', { account, reading_json: JSON.stringify(reading), updated_at: nowIso() }, { conflict: 'account', update: ['reading_json', 'updated_at'] });
  }

  addLimitWait(row) {
    const id = `wait_${crypto.randomUUID().slice(0, 12)}`;
    const ts = nowIso();
    this.#insert('runner_limit_waits', { id, ...row, created_at: ts, updated_at: ts });
    return this.getLimitWait(id);
  }

  getLimitWait(id) { return this.#get('SELECT * FROM runner_limit_waits WHERE id = ?', id) || null; }
  updateLimitWait(id, patch) { this.#patchRow('runner_limit_waits', id, WAIT_PATCH_COLS, patch, { touchUpdatedAt: true }); }
  /** Rows with one of these states, oldest first, of one agent or of all. */
  limitWaits(statuses, uid = null) {
    return this.#all(`SELECT * FROM runner_limit_waits WHERE status IN (${statuses.map(() => '?').join(', ')}) AND (? IS NULL OR instance_uid = ?) ORDER BY rowid`, ...statuses, uid, uid);
  }

  /** One caller gets the row, however many ask. */
  claimLimitWait(id) { return this.#run("UPDATE runner_limit_waits SET status = 'started', updated_at = ? WHERE id = ? AND status = 'waiting'", nowIso(), id).changes === 1; }
  forgetLimitWaits(before) { this.#run("DELETE FROM runner_limit_waits WHERE status != 'waiting' AND updated_at < ?", before); }

  // ---------------- Runs & telemetry ----------------

  settle(run, summary, ok) {
    const { id, channel, agent_id, provider, model } = run;
    const metrics = { input_tokens: summary.input ?? 0, output_tokens: summary.output ?? 0, cost_usd: summary.cost.usd ?? 0 };
    this.updateRun(id, { ...metrics, cached_tokens: summary.cached ?? 0, accounting_json: JSON.stringify(summary) });
    return this.hub.recordRunnerUsage?.({ run_id: id, agent_id, provider, model, ...metrics, turn_ok: ok,
      workspace_id: this.hub.getChannel(channel)?.workspace_id || 'default' });
  }

  createRun({ sources = [], agent_id, instance_uid = '', channel, trigger_seq, hop, provider = null, received_at = null, rejected = false, followup = '', outside = false }) {
    const id = `run_${crypto.randomUUID().slice(0, 12)}`;
    const queued_at = rejected ? null : new Date().toISOString();
    this.#insert('runner_runs', {
      waits_json: queued_at ? JSON.stringify(initialWait(queued_at)) : null,
      id, agent_id, instance_uid, channel, source_json: sources.length ? JSON.stringify(sources) : null, provider, received_at, queued_at, trigger_seq: trigger_seq ?? null, status: 'queued', hop: hop || 0, started_at: nowIso(), followup, outside: outside ? 1 : 0,
    });
    return this.getRun(id);
  }

  updateRun(id, patch) {
    if (patch.ended_at) patch.completed_at = new Date().toISOString();
    this.#patchRow('runner_runs', id, RUN_PATCH_COLS, patch);
    return this.getRun(id);
  }

  /** One statement and one transaction for a whole queue: a busy room changes many reasons at once. */
  saveWaits(rows) {
    if (!rows.length) return;
    const save = this.db.prepare('UPDATE runner_runs SET waits_json=? WHERE id=?');
    const batch = rows.length > 1;
    if (batch) this.db.exec('SAVEPOINT save_waits');
    try {
      for (const [id, json] of rows) save.run(json, id);
      if (batch) this.db.exec('RELEASE save_waits');
    } catch (err) {
      if (batch) this.db.exec('ROLLBACK TO save_waits; RELEASE save_waits');
      throw err;
    }
  }

  history({ agent = '', channel = '', before = Number.MAX_SAFE_INTEGER, trigger = null, limit = 50 } = {}) {
    const args = [before];
    let where = 'rowid < ?';
    if (agent) { where += ' AND agent_id=?'; args.push(agent); }
    if (channel) { where += ' AND channel=?'; args.push(channel); }
    if (trigger) { where += ' AND trigger_seq=?'; args.push(trigger); }
    return this.#all(`SELECT rowid AS cursor, id, agent_id, instance_uid, channel, provider, trigger_seq, reply_seq, status, followup,
      received_at, queued_at, eligible_at, execution_at, dispatched_at, first_response_at, published_at, ended_at, completed_at, waits_json,
      block_code, error_kind, model, adapter_version, executor, session_id, input_tokens, output_tokens, cost_usd, accounting_json FROM runner_runs WHERE ${where} ORDER BY rowid DESC LIMIT ?`,
      ...args, limit).map(({accounting_json, waits_json, instance_uid, ...r})=>({
        ...r, waits: parse(waits_json, null), accounting: parse(accounting_json, null),
        former: instance_uid ? this.hub.currentInstanceUid(r.agent_id) !== instance_uid : null,
      }));
  }

  totals(bySession = false) {
    const fields = ['input','output','cached','uncached','created','reasoning','calls','tools','compactions','cost.usd'];
    const sums = fields.map(k=>`SUM(json_extract(accounting_json,'$.${k}')) AS ${k.split('.').at(-1)}`).join(',');
    return this.#all(`SELECT agent_id,provider, ${bySession ? 'session_id,' : ''} COUNT(*) runs, COUNT(accounting_json) metered,
      COUNT(CASE WHEN json_extract(accounting_json,'$.coverage')='observed' THEN 1 END) observed,
      COUNT(json_extract(accounting_json,'$.cost.usd')) priced,
      SUM(CASE WHEN json_extract(accounting_json,'$.cost.source')='provider' THEN json_extract(accounting_json,'$.cost.usd') END) reported,
      SUM(CASE WHEN json_extract(accounting_json,'$.cost.source')='estimate' THEN json_extract(accounting_json,'$.cost.usd') END) estimated,
      MAX(json_extract(accounting_json,'$.peak.pct')) peak, ${sums}
      FROM runner_runs WHERE accounting_json IS NOT NULL OR (received_at IS NULL AND queued_at IS NULL AND ended_at IS NOT NULL)
      GROUP BY agent_id,provider ${bySession ? ',session_id' : ''} ORDER BY agent_id`);
  }

  // Keep message identities internal to the queue, including follow-ups read by the turn.
  runSources(id) {
    return this.#all("SELECT source_json, trigger_seq FROM runner_runs WHERE id = ? OR (joined_run = ? AND followup = 'read') ORDER BY rowid", id, id)
      .flatMap(r => parse(r.source_json, null) || [{ seq: r.trigger_seq }]);
  }

  getRun(id) { return this.#get(`SELECT ${RUN_COLS} FROM runner_runs WHERE id = ?`, id) || null; }
  listFollowups(limit = 60) { return this.#all(`SELECT ${RUN_COLS} FROM runner_runs WHERE followup != '' ORDER BY rowid DESC LIMIT ?`, limit); }

  isUnanswered(uid, seq) {
    return Boolean(this.#get("SELECT 1 FROM runner_runs WHERE instance_uid = ? AND trigger_seq = ? AND status IN ('queued', 'running', 'awaiting_approval')", uid, seq)
      || this.#get("SELECT 1 FROM runner_limit_waits WHERE instance_uid = ? AND trigger_seq = ? AND status = 'waiting'", uid, seq));
  }

  // Prefer a live attempt over previous retries. Two live rows signal ambiguous fan-out.
  taskRunsForMessage(seq) {
    return this.#all(`SELECT id, agent_id, channel, status, error_kind, started_at, ended_at FROM runner_runs
      WHERE trigger_seq = ? OR reply_seq = ?
      ORDER BY status IN ('queued', 'running', 'awaiting_approval') DESC, rowid DESC LIMIT 2`, seq, seq);
  }

  /** The folder the run worked in. Kept out of the run lists, which others can read. */
  getRunFolder(id) { return this.#get('SELECT cwd FROM runner_runs WHERE id = ?', id)?.cwd || ''; }
  getRunDiff(id) { return this.#getRunJson(id, 'diff_json', null); }
  getRunOutput(id) { return this.#getRunJson(id, 'output_json', null); }
  getRunTimeline(id) { return this.#getRunJson(id, 'timeline_json', []); }

  appendRunEvent(runId, seq, type, payload = {}) {
    try {
      const json = JSON.stringify(payload || {});
      const bytes = Buffer.byteLength(json);
      const payload_json = bytes <= MAX_EVENT_BYTES ? json : JSON.stringify({ payload_omitted: true, payload_bytes: bytes });
      this.#insert('runner_turn_events', {
        run_id: String(runId), seq: Number(seq || 0), type: String(type || 'event').slice(0, 64), payload_json, created_at: nowIso(),
      });
    } catch { /* ignore write errors on closed db */ }
  }

  getRunEvents(runId, { limit = 200, beforeSeq = null } = {}) {
    if (!this.getRun(runId)) return undefined;
    const lim = clamp(limit, 1, 500, 200);
    const params = beforeSeq != null ? [String(runId), beforeSeq, lim] : [String(runId), lim];
    const rows = this.#all(
      `SELECT seq, type, payload_json, created_at FROM runner_turn_events WHERE run_id = ?${beforeSeq != null ? ' AND seq < ?' : ''} ORDER BY seq DESC, id DESC LIMIT ?`,
      ...params,
    ).reverse();
    return rows.map((r) => ({ seq: Number(r.seq || 0), type: r.type, ...parse(r.payload_json, { payload_invalid: true }), created_at: r.created_at }));
  }

  listRuns({ agent = null, limit = 50 } = {}) {
    const lim = clamp(limit, 1, 200, 50);
    const sql = `SELECT ${RUN_COLS} FROM runner_runs${agent ? ' WHERE agent_id = ?' : ''} ORDER BY started_at DESC LIMIT ?`;
    return agent ? this.#all(sql, agent, lim) : this.#all(sql, lim);
  }

  lastFinishedRunSeq(uid, channel) {
    const r = this.#get("SELECT MAX(reply_seq) AS s FROM runner_runs WHERE instance_uid = ? AND channel = ? AND outside = 0 AND status IN ('done','error','interrupted')", uid, channel);
    return Number(r?.s || 0);
  }

  hasAnswered(uid, channel) {
    return Boolean(this.#get("SELECT 1 FROM runner_runs WHERE instance_uid = ? AND channel = ? AND outside = 0 AND status = 'done' LIMIT 1", uid, channel));
  }

  dailySpend(sinceIso) {
    return this.#all('SELECT agent_id, ROUND(cost_usd, 6) AS spent_usd, runs FROM runner_budget_daily WHERE day = ?', sinceIso.slice(0, 10));
  }

  agentDailySpend(agentId, sinceIso) {
    const r = this.#get('SELECT ROUND(cost_usd, 6) AS spent_usd, runs FROM runner_budget_daily WHERE day = ? AND agent_id = ?', sinceIso.slice(0, 10), agentId);
    return { spent_usd: Number(r?.spent_usd || 0), runs: Number(r?.runs || 0) };
  }

  usageSummary({ days = 7 } = {}) {
    const span = Math.floor(clamp(days, 1, 30, 7));
    const now = new Date();
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const sinceMs = todayStart - (span - 1) * 86400_000;
    const sinceIso = new Date(sinceMs).toISOString();
    const todayIso = new Date(todayStart).toISOString();
    const dayRows = this.#all(`SELECT day AS date, ${USAGE_AGG} FROM runner_budget_daily WHERE day BETWEEN ? AND ? GROUP BY day ORDER BY day ASC`, sinceIso.slice(0, 10), todayIso.slice(0, 10));
    const byDate = new Map(dayRows.map((r) => [r.date, r]));
    const daily = Array.from({ length: span }, (_, i) => {
      const date = new Date(sinceMs + i * 86400_000).toISOString().slice(0, 10);
      const r = byDate.get(date);
      return { date, spent_usd: Number(Number(r?.spent_usd || 0).toFixed(6)), runs: Number(r?.runs || 0), input_tokens: Number(r?.input_tokens || 0), output_tokens: Number(r?.output_tokens || 0) };
    });
    const agentRows = this.#all(`SELECT agent_id, ${USAGE_AGG} FROM runner_budget_daily WHERE day BETWEEN ? AND ? GROUP BY agent_id`, sinceIso.slice(0, 10), todayIso.slice(0, 10));
    return { days: span, since: sinceIso, today: todayIso.slice(0, 10), daily, agentRows, todayRows: this.dailySpend(todayIso) };
  }

  // ---------------- Approvals & rules ----------------

  createApproval({ id, run_id, agent_id, instance_uid = '', reply_seq, tool_name, summary, input, reason, can_always, protectedAction = false, expires_at = '' }) {
    const input_json = JSON.stringify(input || {});
    if (Buffer.byteLength(input_json) > MAX_APPROVAL_BYTES) return null;
    this.#insert('runner_approvals', {
      id, run_id, agent_id, instance_uid, reply_seq: reply_seq ?? null, tool_name,
      summary: summary || '', input_json, reason: reason || '', can_always: can_always ? 1 : 0,
      protected: protectedAction ? 1 : 0, status: 'pending', created_at: nowIso(), expires_at,
    });
    return this.getApproval(id);
  }

  getApproval(id) {
    const r = this.#get(`${APPROVALS} WHERE id = ?`, id);
    return r ? hydrateApproval(r) : null;
  }

  listApprovals({ status = 'pending', agent = null, limit = 100 } = {}) {
    const conds = [];
    const vals = [];
    if (status && status !== 'all') { conds.push('status = ?'); vals.push(status); }
    if (agent) { conds.push('agent_id = ?'); vals.push(agent); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    return this.#all(`${APPROVALS} ${where} ORDER BY created_at DESC LIMIT ?`, ...vals, clamp(limit, 1, 500, 100)).map(hydrateApproval);
  }

  resolveApproval(id, { status, decided_by = '', note = '' }) {
    const info = this.#run(
      "UPDATE runner_approvals SET status = ?, decided_by = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      status, decided_by, String(note || '').slice(0, 2000), nowIso(), id,
    );
    return info.changes > 0 ? this.getApproval(id) : null;
  }

  listApprovalRules({ agent = null } = {}) {
    return agent
      ? this.#all("SELECT * FROM runner_approval_rules WHERE agent_id = ? OR agent_id = '*' ORDER BY created_at DESC", String(agent).toLowerCase())
      : this.#all('SELECT * FROM runner_approval_rules ORDER BY created_at DESC');
  }

  getApprovalRule(id) { return this.#get('SELECT * FROM runner_approval_rules WHERE id = ?', id) || null; }

  createApprovalRule({ agent_id = '*', tool_name, pattern, cwd_prefix = '', created_by = '' }) {
    const existing = this.#get('SELECT * FROM runner_approval_rules WHERE agent_id = ? AND tool_name = ? AND pattern = ? AND cwd_prefix = ?', agent_id, tool_name, pattern, cwd_prefix);
    if (existing) return existing;
    const id = `rul_${crypto.randomUUID().slice(0, 12)}`;
    this.#insert('runner_approval_rules', { id, agent_id, tool_name, pattern, cwd_prefix, created_by: String(created_by || '').slice(0, 80), created_at: nowIso() });
    return this.getApprovalRule(id);
  }

  deleteApprovalRule(id) { return this.#deleteBy('runner_approval_rules', 'id', String(id)); }

  // ---------------- Supervised background jobs ----------------

  createJob({ name, command, args = [], cwd = '', restart_policy = 'on-failure', interval_sec = 0, auto_start = false, created_by = '' }) {
    const id = `job_${crypto.randomUUID().slice(0, 10)}`;
    const ts = nowIso();
    this.#insert('runner_jobs', {
      id, name, command, args_json: JSON.stringify(args || []), cwd, restart_policy,
      interval_sec: Number(interval_sec || 0), auto_start: auto_start ? 1 : 0, status: 'stopped',
      created_by: String(created_by || '').slice(0, 80), created_at: ts, updated_at: ts,
    });
    return this.getJob(id);
  }

  getJob(id) {
    const r = this.#get(`SELECT ${JOB_COLS} FROM runner_jobs WHERE id = ?`, String(id));
    return r ? hydrateJob(r) : null;
  }

  getJobLogs(id) {
    const r = this.#get('SELECT logs_json FROM runner_jobs WHERE id = ?', String(id));
    return r ? parse(r.logs_json, []) : [];
  }

  listJobs() { return this.#all(`SELECT ${JOB_COLS} FROM runner_jobs ORDER BY created_at DESC`).map(hydrateJob); }

  updateJob(id, patch = {}) {
    this.#patchRow('runner_jobs', String(id), JOB_PATCH_COLS, patch, { touchUpdatedAt: true, mapVal: (k, v) => (k === 'auto_start' ? (v ? 1 : 0) : v) });
    return this.getJob(id);
  }

  deleteJob(id) { return this.#deleteBy('runner_jobs', 'id', String(id)); }

  // ---------------- Custom orchestration workflows ----------------

  listWorkflows() {
    return this.#all('SELECT id, spec_json, created_at, updated_at FROM runner_workflows ORDER BY updated_at DESC, id ASC')
      .map((r) => {
        const spec = parse(r.spec_json, null);
        return spec ? { ...spec, id: r.id, custom: true, created_at: r.created_at, updated_at: r.updated_at } : null;
      })
      .filter(Boolean);
  }

  getWorkflow(id) {
    const r = this.#get('SELECT id, spec_json, created_at, updated_at FROM runner_workflows WHERE id = ?', String(id));
    if (!r) return null;
    const spec = parse(r.spec_json, null);
    return spec ? { ...spec, id: r.id, custom: true, created_at: r.created_at, updated_at: r.updated_at } : null;
  }

  saveWorkflow(spec) {
    const now = nowIso();
    this.#insert('runner_workflows', {
      id: spec.id,
      spec_json: JSON.stringify(spec),
      created_at: now,
      updated_at: now,
    }, { conflict: 'id', update: ['spec_json', 'updated_at'] });
    return this.getWorkflow(spec.id);
  }

  deleteWorkflow(id) { return this.#deleteBy('runner_workflows', 'id', String(id)); }

  // ---------------- Agent memory ----------------

  addMemory({ agent_id, owner_uid = '', scope = 'private', content, tags = [], source = '' }) {
    const text = String(content || '').trim();
    if (!text) throw new Error('memory content cannot be empty');
    if (scope !== 'private' && scope !== 'shared') throw new Error("scope must be 'private' or 'shared'");
    const info = this.#insert('agent_memory', {
      agent_id, owner_uid, scope, content: text.slice(0, 4000),
      tags_json: JSON.stringify((tags || []).map(String).slice(0, 12)), source: String(source).slice(0, 120), created_at: nowIso(),
    });
    return this.getMemory(Number(info.lastInsertRowid));
  }

  getMemory(id) {
    const r = this.#get('SELECT * FROM agent_memory WHERE id = ?', id);
    return r ? { ...r, tags: parse(r.tags_json, []) } : null;
  }

  deleteMemory(id) { return this.#deleteBy('agent_memory', 'id', Number(id)); }

  listMemory(uid, { query = '', limit = 50 } = {}) {
    const lim = clamp(limit, 1, 200, 50);
    const q = String(query || '').trim();
    // Filter before LIMIT on both paths. Old compaction prose has no room binding.
    const visible = `((m.owner_uid = ? AND m.owner_uid != '') OR m.scope = 'shared')
      AND m.source NOT GLOB 'compact:*' AND (m.source != 'compaction' OR
        CASE WHEN json_valid(m.tags_json) THEN json_extract(m.tags_json,'$[0]') END = 'continuation-v1')`;
    let rows = null;
    if (q && this.memoryFts) {
      const expr = buildSafeFtsQuery(q.split(/\s+/).slice(0, 6).join(' '));
      try {
        rows = this.#all(
          `SELECT m.* FROM agent_memory m JOIN agent_memory_fts f ON f.rowid = m.id WHERE ${visible}
            AND agent_memory_fts MATCH ? ORDER BY m.id DESC LIMIT ?`,
          uid, expr.replace(/ AND /g, ' OR '), lim,
        );
      } catch { rows = null; }
    }
    if (!rows) {
      const { sql, terms } = searchTerms(q, ['content', 'tags_json'], { any: true });
      rows = this.#all(`SELECT m.* FROM agent_memory m WHERE ${visible}${q ? ' AND ' + sql : ''} ORDER BY m.id DESC LIMIT ?`, uid, ...terms, lim);
    }
    return rows.map((r) => ({ ...r, tags: parse(r.tags_json, []) }));
  }
}

function hydrateJob(r) {
  const { args_json, ...rest } = r;
  return {
    ...rest, args: parse(args_json, []), cwd: r.cwd || '', restart_policy: r.restart_policy || 'on-failure',
    interval_sec: Number(r.interval_sec || 0), auto_start: Boolean(r.auto_start), status: r.status || 'stopped',
    pid: r.pid == null ? null : Number(r.pid), last_exit_code: r.last_exit_code == null ? null : Number(r.last_exit_code),
    restart_count: Number(r.restart_count || 0), last_started_at: r.last_started_at || null,
    last_stopped_at: r.last_stopped_at || null, created_by: r.created_by || '',
  };
}

/** With the room it belongs to, also after its run is over. */
const APPROVALS = "SELECT *, COALESCE((SELECT channel FROM runner_runs WHERE runner_runs.id = run_id), '') AS channel FROM runner_approvals";

function hydrateApproval(r) {
  const { input_json, instance_uid: _uid, ...rest } = r;
  return { ...rest, input: parse(input_json, { input_invalid: true }), can_always: Boolean(r.can_always), protected: Boolean(r.protected) };
}
