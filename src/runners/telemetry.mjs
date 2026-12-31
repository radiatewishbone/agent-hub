// Numeric observations only. A run may contain many responses; the run is the
// unit of budget settlement. Never derive occupancy by summing responses.
import { createHash } from 'node:crypto';
import { getModelPricing } from './presets.mjs';

export const ACCOUNTING_VERSION = 2;
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const count = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : null);
const amount = (x) => (Number.isFinite(x) && x >= 0 ? x : null);
const money = (x) => Number(x.toFixed(9));
const fields = ['input', 'output', 'cached', 'created', 'reasoning'];
const sum = (rows, field) => (rows.some((r) => r[field] != null) ? rows.reduce((n, r) => n + (r[field] ?? 0), 0) : null);

export function usageWatermark(total) {
  const reported = count(total?.totalTokens ?? total?.total_tokens);
  if (reported !== null) return reported;
  if (count(total?.inputTokens) === null || count(total?.outputTokens) === null) return null;
  return count(total.inputTokens + total.outputTokens);
}

export function normalizeUsage(u, provider) {
  if (!u || typeof u !== 'object') return null;
  // Omitted fields can arrive later in the stream. Invalid counts must stay visible.
  let invalid = false;
  const read = (value) => {
    const n = count(value);
    if (value != null && n === null) invalid = true;
    return n;
  };
  const base = read(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens);
  let output = read(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens);
  const additive = provider === 'claude' || u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null;
  const created = read(u.cache_creation_input_tokens);
  const cached = read(
    additive
      ? u.cache_read_input_tokens
      : (u.prompt_tokens_details?.cached_tokens ??
          u.cachedInputTokens ??
          u.cached_input_tokens ??
          u.cached_tokens ??
          u.cachedTokens),
  );
  const input = base === null ? null : read(base + (additive ? (cached || 0) + (created || 0) : 0));
  const reasoning = read(
    u.reasoningOutputTokens ?? u.reasoning_output_tokens ?? u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens,
  );
  if (input === null && output === null) return null;
  // OpenAI/Codex report reasoning inside output. Only add if a total proves otherwise.
  const total = read(u.totalTokens ?? u.total_tokens);
  if (input !== null && output !== null) {
    if (reasoning && input + output + reasoning === total) output += reasoning;
    if (total !== null && input + output > total) invalid = true;
  }
  if ((input !== null && cached > input) || (output !== null && reasoning > output)) invalid = true;
  return {
    input,
    output,
    created,
    cached: input !== null && cached > input ? null : cached,
    reasoning,
    ...(invalid ? { invalid: true } : {}),
    partial: invalid || input === null || output === null,
  };
}

function ratesFor(model, config) {
  const p = getModelPricing(model, config);
  return model && p.matched && !p.isLocal
    ? { input: p.input, cached: p.cachedInput, output: p.output, write: p.input * 1.25 }
    : null;
}

export function estimateUsage(t, model, config) {
  if (!t || t.invalid) return null;
  const p = getModelPricing(model, config);
  if (!model || !p.matched || p.isLocal || t.input === null || t.output === null) return null;
  return money(
    ((t.input - (t.cached || 0) + (t.created || 0) * 0.25) * p.input + (t.cached || 0) * p.cachedInput + t.output * p.output) /
      1e6,
  );
}

export class Telemetry {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS runner_meter(
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
        identity TEXT UNIQUE, observed TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS meter_page ON runner_meter(run_id, kind, id);
      CREATE INDEX IF NOT EXISTS meter_time ON runner_meter(run_id, id);
      CREATE TABLE IF NOT EXISTS runner_meter_seen(identity TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS runner_meter_counters(scope TEXT PRIMARY KEY, total REAL) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS meter_retire BEFORE DELETE ON runner_runs BEGIN
        INSERT OR IGNORE INTO runner_meter_seen SELECT identity FROM runner_meter
          WHERE run_id=OLD.id AND identity IS NOT NULL AND kind IN ('response','cost');
      END;
      CREATE TRIGGER IF NOT EXISTS meter_cleanup AFTER DELETE ON runner_runs BEGIN
        DELETE FROM runner_meter WHERE run_id=OLD.id;
      END;
    `);
    this.claim = db.prepare('INSERT OR IGNORE INTO runner_meter_seen(identity) VALUES(?)');
    this.retired = db.prepare('SELECT 1 FROM runner_meter_seen WHERE identity=?');
    this.write = db.prepare(`INSERT INTO runner_meter(run_id,kind,identity,observed,data) VALUES(?,?,?,?,?)
      ON CONFLICT(identity) DO NOTHING`);
    this.find = db.prepare('SELECT run_id,data FROM runner_meter WHERE identity=?');
    this.replace = db.prepare('UPDATE runner_meter SET data=? WHERE identity=? AND run_id=?');
  }

  // A replay can contain text and tools even if there is no usage record.
  acceptClaudeEvent(config, session, kind, id) {
    return !!this.claim.run(key('claude-event', config.uid, session, kind, id)).changes;
  }

  add(run, kind, data, identity = null) {
    return Boolean(this.write.run(run, kind, identity, new Date().toISOString(), JSON.stringify(data)).changes);
  }

  response(
    run,
    config,
    { session = '', model = '', source, child, id, turn, total, usage, anonymous = false, delta = false, streaming = delta },
    live,
  ) {
    const t = normalizeUsage(usage, config.provider);
    if (!t) {
      this.add(run, 'gap', { reason: 'missing or malformed usage' });
      if (live) Object.assign(live, { missing: true, usd: null });
      return;
    }
    // Codex has no response id on older transports. A thread watermark plus
    // turn id survives retransmission and distinguishes identical last samples.
    const counter = usageWatermark(total);
    const stable = (typeof id === 'string' && id) || (counter && turn ? [turn, counter] : null);
    const identity = stable ? key(config.uid, config.provider, session, source, child || null, stable) : null;
    if (typeof model !== 'string' || model.length > 160) model = '';
    const previous = identity && this.find.get(identity);
    if (identity && (this.retired.get(identity) || (previous && previous.run_id !== run))) {
      this.add(run, 'gap', { reason: 'already attributed' }, key(run, identity));
      return;
    }
    const prior = previous && JSON.parse(previous.data);
    // Replayed streams can bracket two final reports. Compare only fields
    // actually supplied in those reports, including an explicit zero.
    const finalParts = source === 'claude-message' ? { ...prior?.finalParts } : null;
    let conflict = false;
    if (!streaming && (prior || finalParts)) {
      for (const field of ['cached', 'created', 'reasoning']) {
        if (t[field] == null) continue;
        const known = (finalParts || prior)[field];
        if (known != null && known !== t[field]) {
          conflict = true;
          this.add(run, 'gap', { reason: 'inconsistent replay', field }, key('changed', identity, field));
          if (field !== 'reasoning' && live) Object.assign(live, { missing: true, usd: null });
        } else if (finalParts) finalParts[field] = t[field];
      }
    }
    if (prior) {
      if (source !== 'claude-message') {
        if (!conflict && (t.invalid || fields.some((k) => t[k] !== prior[k])))
          this.add(run, 'gap', { reason: 'inconsistent replay' }, key('changed', identity));
        return;
      }
      // message_start, message_delta and assistant can describe one response.
      for (const field of fields) if (prior[field] != null) t[field] = Math.max(prior[field], t[field] ?? 0);
      if (finalParts) Object.assign(t, finalParts);
      if (prior.invalid || (t.output != null && t.reasoning > t.output) || (t.input != null && t.cached > t.input))
        t.invalid = true;
      t.partial = !!t.invalid || t.input == null || t.output == null;
    }
    const data = {
      ...t,
      model,
      source,
      helper: Boolean(child),
      ...(finalParts ? { finalParts } : {}),
      counter,
      rates: ratesFor(model, config),
      estimated: estimateUsage(t, model, config),
      uncertain: anonymous || !stable || (delta && (!previous || prior.uncertain)),
    };
    if (previous) this.replace.run(JSON.stringify(data), identity, run);
    else this.add(run, 'response', data, identity);
    if (!live) return;
    // Increment just this turn's display counters. Full settlement and crash
    // recovery always read the durable observations.
    live.calls = (live.calls || 0) + (prior ? 0 : 1);
    for (const field of ['input', 'output', 'estimated']) {
      if (data[field] != null) live[field] = (live[field] ?? 0) + data[field] - (prior?.[field] ?? 0);
    }
    live.priced = (live.priced || 0) + Number(data.estimated != null) - Number(prior?.estimated != null);
    live.usd = !live.missing && live.calls === live.priced ? money(live.estimated) : null;
  }

  providerCost(run, config, session, cost) {
    const { id, previous, fresh, ...data } = cost;
    const identity = id ? key('cost', config.uid, session, id) : key('cost', run);
    const prior = this.find.get(identity);
    if (this.retired.get(identity) || prior) {
      if (prior?.run_id !== run) this.add(run, 'gap', { reason: 'already attributed' }, key(run, identity));
      return;
    }
    if (!Object.hasOwn(data, 'total')) return this.add(run, 'cost', data, identity);
    // Only the last accepted observation can supply the next process delta.
    const scope = key(config.uid, config.provider, session);
    this.db.exec('SAVEPOINT meter_cost');
    try {
      const last = this.db.prepare('SELECT total FROM runner_meter_counters WHERE scope=?').get(scope);
      if (data.basis === 'cumulative' && (last ? last.total !== previous : !fresh)) {
        data.delta = null;
        data.basis = 'unbased';
      }
      if (this.add(run, 'cost', data, identity)) {
        this.db.prepare('INSERT OR REPLACE INTO runner_meter_counters(scope,total) VALUES(?,?)').run(scope, data.total);
      }
      this.db.exec('RELEASE meter_cost');
    } catch (err) {
      this.db.exec('ROLLBACK TO meter_cost; RELEASE meter_cost');
      throw err;
    }
  }

  tool(run, id, name, result) {
    if (!/^[a-zA-Z0-9_.:-]{1,100}$/.test(name)) name = 'other';
    const identity = key(run, 'tool', id);
    if (!result) return this.add(run, 'tool', { name: String(name).slice(0, 100), outcome: 'pending' }, identity);
    const previous = this.find.get(identity);
    const data = previous ? JSON.parse(previous.data) : { name: String(name).slice(0, 100), missing_start: true };
    if (data.outcome && data.outcome !== 'pending') return;
    data.outcome = result.ok ? 'ok' : 'error';
    data.duration_ms = count(result.durationMs);
    // Only classify structured results, not arbitrary text resembling a failure.
    let output = result.output;
    if (typeof output === 'string' && output.length < 8192 && output.startsWith('{')) {
      try {
        output = JSON.parse(output);
      } catch {
        output = null;
      }
    }
    if (output?.conflict === true || output?.ok === false) data.outcome = output.conflict ? 'conflict' : 'error';
    if (/hub_(read|wait)$/.test(data.name) && Array.isArray(output?.messages)) data.empty = !output.messages.length;
    if (previous) this.replace.run(JSON.stringify(data), identity, run);
    else this.add(run, 'tool', data, identity);
  }

  context(run, live) {
    if (live.contextUsed == null) return;
    this.add(run, 'context', {
      used: live.contextUsed,
      window: live.contextWindow,
      pct: live.contextPct,
      source: live.contextWindowSource,
    });
  }

  page(run, before = Number.MAX_SAFE_INTEGER, limit = 100) {
    return this.db
      .prepare('SELECT id,kind,observed,data FROM runner_meter WHERE run_id=? AND id<? ORDER BY id DESC LIMIT ?')
      .all(run, before, Math.min(200, Math.max(1, limit)))
      .map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  summary(run, config = {}, result = {}) {
    const samples = [],
      gaps = new Set(),
      disputed = new Set(),
      families = Object.create(null);
    let tools = 0,
      compactions = 0,
      restarts = 0,
      current = null,
      peak = null,
      cost = null;
    const rows = this.db.prepare('SELECT kind,data FROM runner_meter WHERE run_id=? ORDER BY id');
    // Avoid building named objects for every event on Node versions that support array rows.
    rows.setReturnArrays?.(true);
    for (const row of rows.iterate(run)) {
      const d = JSON.parse(row[1] ?? row.data);
      switch (row[0] ?? row.kind) {
        case 'response':
          samples.push(d);
          break;
        case 'gap':
          gaps.add(d.reason);
          if (d.field) disputed.add(d.field);
          break;
        case 'cost':
          cost = d;
          break;
        case 'compaction':
          compactions++;
          if (d.restart) restarts++;
          current = null;
          break;
        case 'context':
          current = d;
          if (d.pct != null && (!peak || d.pct > peak.pct)) peak = d;
          break;
        case 'tool': {
          tools++;
          const f = (families[d.name] ||= { calls: 0, errors: 0, pending: 0, conflicts: 0, empty: 0, timed: 0, ms: 0 });
          f.calls++;
          if (d.outcome === 'pending') f.pending++;
          if (d.outcome === 'error') f.errors++;
          if (d.outcome === 'conflict') f.conflicts++;
          if (d.empty) f.empty++;
          if (d.duration_ms != null) {
            f.timed++;
            f.ms += d.duration_ms;
          }
          break;
        }
      }
    }
    const fallback = normalizeUsage(result.usage, config.provider);
    const t = Object.fromEntries(fields.map((k) => [k, sum(samples, k)]));
    const replay = gaps.has('already attributed');
    let source = samples[0]?.source || 'unavailable';
    if (!samples.length && fallback && !replay && !result.metered) {
      Object.assign(t, fallback);
      source = result.usageSource || 'turn-summary';
      gaps.add('no response detail');
    }
    if (compactions) gaps.add('compaction usage may be absent');
    if (families.spawnAgent || families.Agent || families.Task || samples.some((s) => s.helper))
      gaps.add('helper usage may be incomplete');
    if (samples.some((s) => s.uncertain || s.partial)) gaps.add('partial response or no stable id');
    if (source === 'claude-message' && fallback && !replay && (fallback.input > t.input || fallback.output > t.output)) {
      // Do not add a whole-turn result on top of streamed messages.
      for (const k of fields) if (fallback[k] != null) t[k] = Math.max(t[k] || 0, fallback[k]);
      gaps.add('turn exceeds message coverage');
    }
    for (const field of disputed) t[field] = null;
    const cacheConflict = disputed.has('cached') || disputed.has('created');
    // Never infer a cache miss from a response that omitted its cache fields.
    const missingCache = cacheConflict || samples.some((s) => s.cached == null || (s.source === 'claude-message' && s.created == null));
    const uncached =
      missingCache || t.cached == null || t.input == null ? null : Math.max(0, t.input - t.cached - (t.created || 0));
    // Missing child responses need not share the final model or its rate.
    const estimated = cacheConflict || gaps.has('turn exceeds message coverage') || gaps.has('missing or malformed usage')
      ? null
      : samples.length
        ? samples.every((s) => s.estimated != null)
          ? money(sum(samples, 'estimated'))
          : null
        : estimateUsage(t, result.model || config.model, config);
    // Single-turn adapters can report the exact charge even for an unpriced
    // model. A long-lived provider counter still needs a known baseline.
    const u = result.usage;
    const direct = result.usageSource && !samples.length && !replay && !cost && !result.costCounter
      ? amount(u?.total_cost_usd ?? u?.cost_usd ?? u?.costUsd)
      : null;
    const reported = cost?.delta ?? direct;
    const rates = ratesFor(result.model || samples[0]?.model || config.model, config);
    const mixed = new Set(samples.map((s) => s.model)).size > 1;
    const usd = reported ?? estimated;
    return {
      version: ACCOUNTING_VERSION,
      ...(result.clientModels?.length ? { clientModels: result.clientModels } : {}),
      ...t,
      uncached,
      calls: samples.length || null,
      tools,
      families,
      current,
      peak,
      compactions,
      restarts,
      source,
      gaps: [...gaps],
      coverage: t.input == null && t.output == null ? 'unknown' : gaps.size ? 'partial' : 'observed',
      cost: {
        usd,
        source: reported != null ? 'provider' : estimated != null ? 'estimate' : 'unknown',
        estimated,
        rates: mixed ? null : samples.length ? samples[0].rates : rates,
        mixed,
        missingCache,
        basis: cost?.basis || (direct == null ? null : 'turn'),
      },
    };
  }
}

// Claude's result cost belongs to a long-lived CLI process, not necessarily
// to the current prompt. Never assume a resumed process started at zero.
export class CostCounter {
  constructor(fresh) {
    this.fresh = fresh;
    this.prior = fresh ? 0 : null;
    this.seen = new Set();
  }
  observe(value, id) {
    if (id && this.seen.has(id)) return { delta: null, basis: 'replay' };
    if (id) this.seen.add(id);
    const previous = this.prior, fresh = this.fresh;
    this.fresh = false;
    this.prior = amount(value);
    if (this.prior == null) return { delta: null, basis: 'missing', total: null };
    if (previous == null || value < previous) return { delta: null, basis: previous == null ? 'unbased' : 'reset', total: value };
    return { delta: money(value - previous), basis: 'cumulative', total: value, previous, fresh };
  }
}
