// Claude Code adapter: one long-lived `claude -p` process per managed agent speaking stream-json.
import { CostCounter } from '../telemetry.mjs';
import crypto from 'node:crypto';
import { estimateTurnCost, resolveContextWindow } from '../presets.mjs';
import { planOf, readClaudeEvent, readClaudeUsage } from '../plan-limits.mjs';
import { claudeProtectedDenyRules } from '../protected.mjs';
import { claudeReadOnlyDenyRules } from '../workspace.mjs';
import { StdioSession, emitToolResult, emitUsageEvent, toolDuration } from './shared.mjs';
import { summarizeToolInput } from './summaries.mjs';

const PERMISSION_MODE = { ask: 'default', 'auto-edits': 'acceptEdits', auto_safe: 'default', auto: 'auto', plan: 'plan', 'read-only': 'dontAsk', yolo: 'bypassPermissions' };

// A message written to stdin during a turn is read in that turn, after the tool calls that are running.
// If the turn ends first, Claude Code answers it in a turn of its own, which nobody has to ask for.
// https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage (priority) and #user_message_uuids:
// every result lists the messages its turn read since SDK 0.3.265, taken here as Claude Code 2.1.265.
const STEER_SINCE = [2, 1, 265];
const STEER_START_MS = 60_000; // A UserPromptSubmit hook can drop a waiting message without a word.

function atLeast(version, wanted) {
  const have = /(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!have) return false;
  const i = wanted.findIndex((n, at) => have[at] !== n);
  return i < 0 || have[i] > wanted[i];
}

const hasInputUsage = (u) => u?.input_tokens != null || u?.cache_creation_input_tokens != null || u?.cache_read_input_tokens != null;
const readUuids = (ev) => (Array.isArray(ev.user_message_uuids) ? ev.user_message_uuids : [ev.user_message_uuid]).filter(Boolean);

export const claudePermissionMode = (approvalMode) => PERMISSION_MODE[approvalMode] || 'default';

export function claudeModelArg(config) {
  const model = String(config.model || '').trim();
  return !model ? null : config.context === '1m' && !/\[1m\]$/i.test(model) ? `${model}[1m]` : model;
}

// Client totals can span turns. Preserve raw token counters separately from response usage.
function clientModels(usage) {
  const rows = [];
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return rows;
  const known = /^(?:anthropic\/)?(?:claude-)?(?:[0-9.-]+-)?(?:haiku|sonnet|opus|fable)(?:-[0-9.-]+)?(?:-latest)?(?:\[1m\])?$/i;
  for (const model of Object.keys(usage)) {
    if (model.length > 120 || !known.test(model)) continue;
    const counters = usage[model];
    if (!counters || typeof counters !== 'object' || Array.isArray(counters)) continue;
    const row = { model };
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']) {
      const value = counters[field];
      if (Number.isSafeInteger(value) && value >= 0) row[field] = value;
    }
    if (Object.keys(row).length > 1) rows.push(row);
    if (rows.length === 32) break;
  }
  return rows;
}

// modelUsage can also include helper models. Only use an unambiguous match for the active one.
function reportedWindow(modelUsage, model) {
  if (!model || !modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return 0;
  if (Object.hasOwn(modelUsage, model)) return modelUsage[model]?.contextWindow;
  const normalize = (name) => String(name).toLowerCase().replace(/^anthropic\//, '').replace(/\[1m\]$/, '');
  const active = normalize(model);
  const alias = /^(opus|sonnet|haiku|fable)$/.test(active);
  const matches = Object.keys(modelUsage).filter((key) =>
    normalize(key) === active || (alias && normalize(key).startsWith(`claude-${active}-`)));
  return matches.length === 1 ? modelUsage[matches[0]]?.contextWindow : 0;
}

/** Build the CLI argument list for a Claude managed agent. */
export function buildClaudeArgs(config, { resumeSessionId = null, fork = false, systemPrompt = '', mcpConfigFile = null, readOnlyDirs = [] } = {}) {
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio',
    '--permission-mode', claudePermissionMode(config.approvalMode),
  ];
  const model = claudeModelArg(config);
  if (model) args.push('--model', model);
  if (config.effort) args.push('--effort', config.effort);
  if (config.speed === 'fast') args.push('--settings', JSON.stringify({ fastMode: true, fastModePerSessionOptIn: true }));
  if (config.approvalMode === 'yolo') args.push('--allow-dangerously-skip-permissions');
  if (config.autocompact) args.push('--autocompact', String(config.autocompact));
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile);
  if (!config.inheritUserMcp) args.push('--strict-mcp-config');

  const allowed = [...(config.allowedTools || []), ...(mcpConfigFile && config.hubTools ? ['mcp__agent-hub'] : [])];
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  const denied = [...(config.disallowedTools || []), ...claudeReadOnlyDenyRules(readOnlyDirs.length ? readOnlyDirs : config.readOnlyDirs || [])];
  if (config.approvalMode === 'yolo' || config.approvalMode === 'auto') denied.push(...claudeProtectedDenyRules());
  if (denied.length) args.push('--disallowedTools', [...new Set(denied)].join(','));
  for (const d of config.addDirs || []) args.push('--add-dir', d);
  if (config.maxBudgetUsd) args.push('--max-budget-usd', String(config.maxBudgetUsd));
  if (resumeSessionId) args.push('--resume', resumeSessionId, ...(fork ? ['--fork-session'] : []));
  return args;
}

const errors = new Set(['error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']);
const identifier = value => typeof value === 'string' && !!value.trim();

const counters = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
function matchingUsage(a, b, summary = false) {
  return counters.every(k => {
    if (summary && k.startsWith('cache_') && a?.[k] == null && b?.[k] == null) return true;
    if (!Number.isSafeInteger(a?.[k]) || a[k] < 0 || !Number.isSafeInteger(b?.[k])) return false;
    return summary && k === 'output_tokens' ? a[k] <= b[k] : a[k] === b[k];
  });
}

// Some older streams omit the last block and result identifiers. Do not
// accept an arbitrary result after message_start. Require matching output.
function legacyOutput(ev, session) {
  if ('uuid' in ev || !identifier(ev.result)) return false;
  if (session.streamingMessage && session.turnText.length > session.streamOffset)
    return ev.result === session.turnText || ev.result === session.turnText.slice(session.streamOffset).trimStart();
  return !('subtype' in ev) && session.anonymous && session.streamUsage?.output_tokens > 0 && matchingUsage(session.streamUsage, ev.usage);
}

// stream-json has no prompt RPC id. Bind to one process, one initialized
// session and one outstanding input. A result UUID identifies the *output*.
function terminal(ev, session) {
  if (!identifier(session.sessionId) || ev.session_id !== session.sessionId) return false;
  const output = session.parentOutput || legacyOutput(ev, session);
  if ('uuid' in ev ? !identifier(ev.uuid) : session.tagged || session.skipStream || !output) return false;
  if ('is_error' in ev && typeof ev.is_error !== 'boolean') return false;
  if ('result' in ev && typeof ev.result !== 'string') return false;
  if ('subtype' in ev && ev.subtype !== 'success' && !errors.has(ev.subtype)) return false;
  // The last assistant step can request a tool just as the CLI exhausts a limit.
  if (ev.stop_reason === 'tool_use') {
    if (!errors.has(ev.subtype) || ev.is_error !== true) return false;
  } else if ('stop_reason' in ev && ev.stop_reason !== null && !['end_turn','stop_sequence','max_tokens','refusal','model_context_window_exceeded'].includes(ev.stop_reason)) return false;
  if (errors.has(ev.subtype)) return typeof ev.is_error === 'boolean' && (typeof ev.result === 'string' || Array.isArray(ev.errors));
  if (ev.subtype === 'success') return typeof ev.result === 'string' && typeof ev.is_error === 'boolean';
  // Earlier output did not always have a subtype. Require an actual parent
  // message plus a result and a status or metering, not a usage sample alone.
  return output && typeof ev.result === 'string' && (typeof ev.is_error === 'boolean' || Number.isSafeInteger(ev.usage?.input_tokens));
}

export class ClaudeSession extends StdioSession {
  constructor(opts) {
    super(opts, ['model', 'approvalMode', 'planMode']);
    this.acceptEvent = opts.acceptEvent;
    this.messages = new Set();
    this.assistantIds = new Set();
    this.deltaIds = new Set();
    this.costCounter = new CostCounter(!opts.resumeSessionId);
    this.mcpConfigFile = opts.mcpConfigFile || null;
    this.readOnlyDirs = opts.readOnlyDirs || [];
    this.toolNames = new Map();
    this.startedToolIds = new Set();
    this.textSeenForMessage = new Set();
    this.currentMessageId = null;
    this.activeApprovalMode = opts.config.approvalMode || 'ask';
    this.inThinkingBlock = false;
    this.currentThinking = '';
    this.lastStepUsage = null;
    this.currentTextBlockKey = null;
    this.forkOf = opts.fork ? opts.resumeSessionId : ''; // open in a window of the owner's: this one gets a copy to go on with
    this.reportedContext = opts.resumeContext || null;
    this.contextMode = opts.config.context || 'default';
    this.limitReached = false;
    this.usageAsk = { id: '', at: -Infinity, off: !planOf(opts.config) };
    this.cliVersion = '';
    this.steers = new Map(); // uuid -> { id, read, cancelled }
    this.held = null; // what Claude Code says about a turn it started by itself, until adoptTurn()
    this.adopted = ''; // the message that opened such a turn
    this.adoptTimer = null;
    this.steerStartMs = opts.steerStartMs || STEER_START_MS;
    this.stopReason = '';
  }

  /** null: Claude Code has not said its version yet. */
  get canSteer() { return this.cliVersion ? atLeast(this.cliVersion, STEER_SINCE) : null; }

  start() {
    if (this.alive) return;
    const args = [
      ...this.command.prefixArgs,
      ...buildClaudeArgs(this.config, { resumeSessionId: this.sessionId, fork: Boolean(this.forkOf) && this.sessionId === this.forkOf, systemPrompt: this.systemPrompt, mcpConfigFile: this.mcpConfigFile, readOnlyDirs: this.readOnlyDirs }),
    ];
    this.spawnChild(args, {
      onLine: (line) => this.parseJsonLine(line, (ev) => this.#onEvent(ev)),
      onExit: (code, signal, errMsg) =>
        this.handleExit(code, signal, errMsg, {
          label: 'claude',
          onCleanup: () => { clearTimeout(this.adoptTimer); this.steers.clear(); this.held = null; this.adopted = ''; },
          buildTurnEnd: (exitErr) => ({ ok: false, resultText: '', costUsd: 0, usage: null, sessionId: this.sessionId, error: this.stopReason || exitErr.message, denials: [] }),
        }),
    });
  }

  #sendControl(request) {
    const request_id = crypto.randomUUID();
    this.writeJson({ type: 'control_request', request_id, request });
    return request_id;
  }

  /** How full the plan is, both windows at once. Costs no usage. A Claude Code that does not know the question is asked once. */
  #askUsage(now) {
    if (this.usageAsk.off || (!now && performance.now() - this.usageAsk.at < 60_000)) return;
    Object.assign(this.usageAsk, { id: this.#sendControl({ subtype: 'get_usage', skip_behaviors: true }), at: performance.now() });
  }

  #resetTurn(clearSessionMaps = false) {
    this.resetTurnState();
    this.messages.clear();
    this.assistantIds.clear();
    this.deltaIds.clear();
    this.parentOutput = false;
    this.streamOffset = 0;
    this.streamUsage = null;
    this.skipStream = false;
    this.currentMessageId = null;
    this.anonymous = false;
    this.streamingMessage = false;
    this.currentTextBlockKey = null;
    this.startedToolIds.clear();
    this.inThinkingBlock = false;
    this.currentThinking = '';
    this.lastStepUsage = null;
    if (clearSessionMaps) { this.textSeenForMessage.clear(); this.toolNames.clear(); }
  }

  sendTurn(text, turnOpts = {}) {
    if (this.busy || this.retireTransport) throw new Error('Claude transport unavailable for reuse');
    if (!this.alive) this.start();
    const overrides = turnOpts?.overrides && typeof turnOpts.overrides === 'object' ? turnOpts.overrides : null;
    this.contextMode = /\[1m\]$/i.test(overrides?.model || this.config.model) ? '1m' : this.config.context || 'default';
    if (overrides) {
      const nextMode = overrides.planMode === true ? 'plan' : overrides.approvalMode || null;
      if (nextMode && nextMode !== this.activeApprovalMode) {
        this.activeApprovalMode = nextMode;
        this.#sendControl({ subtype: 'set_permission_mode', mode: claudePermissionMode(nextMode) });
      }
      if (overrides.model && overrides.model !== this.activeModel) {
        const mapped = claudeModelArg({ ...this.config, model: overrides.model }) || overrides.model;
        this.activeModel = mapped;
        this.#sendControl({ subtype: 'set_model', model: mapped });
      }
    }
    this.busy = true;
    this.#resetTurn(false);
    this.#writeUser(text, turnOpts?.images);
  }

  #writeUser(text, images, extra = {}) {
    const content = (Array.isArray(images) ? images : [])
      .filter((img) => img?.base64 && img?.mime)
      .map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.base64 } }));
    content.push({ type: 'text', text });
    this.writeJson({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.sessionId || undefined, ...extra });
  }

  /** Give the running turn one more message. True: Claude Code has it. It has read it at `steered`. */
  async steer(id, text, { images } = {}) {
    if (!this.busy || !this.alive || !this.canSteer) return false;
    const uuid = crypto.randomUUID();
    this.steers.set(uuid, { id, read: false, cancelled: false });
    this.#writeUser(text, images, { uuid, priority: 'next' });
    return true;
  }

  /** Follow the turn that Claude Code starts by itself on a message named in `carried`. */
  adoptTurn(id) {
    const uuid = [...this.steers].find(([, s]) => s.id === id)?.[0];
    if (!uuid || !this.alive || !this.held) return false;
    this.steers.delete(uuid);
    this.adopted = uuid;
    this.busy = true;
    this.#resetTurn(false);
    this.#awaitAdopted();
    queueMicrotask(() => {
      const held = this.held || [];
      this.held = null;
      for (const ev of held) this.#onEvent(ev);
    });
    return true;
  }

  #awaitAdopted() {
    clearTimeout(this.adoptTimer);
    this.adoptTimer = setTimeout(() => {
      this.stopReason = 'Claude Code did not start on this message. A hook in its settings may have stopped it.';
      this.stop();
    }, this.steerStartMs);
    this.adoptTimer.unref?.();
  }

  #noteRead(ev) {
    for (const uuid of readUuids(ev)) {
      const s = this.steers.get(uuid);
      if (s && !s.read) { s.read = true; this.emit('steered', { id: s.id }); }
    }
  }

  respondPermission(requestId, decision) {
    const req = this.pendingPermissions.get(requestId);
    if (!req) return false;
    this.pendingPermissions.delete(requestId);
    const planApproved = decision.behavior === 'allow' && req.toolName === 'ExitPlanMode';
    if (planApproved) this.activeApprovalMode = 'ask'; // so that the next turn switches plan mode on again
    const response =
      decision.behavior === 'allow'
        ? {
            behavior: 'allow',
            updatedInput: decision.updatedInput || req.input,
            ...(decision.always && Array.isArray(req.suggestions) && req.suggestions.length
              ? { updatedPermissions: req.suggestions.map((s) => ({ ...s, destination: 'session' })) }
              : {}),
            ...(planApproved ? { updatedPermissions: [{ type: 'setMode', mode: claudePermissionMode('ask'), destination: 'session' }] } : {}),
          }
        : { behavior: 'deny', message: decision.message || 'Denied by the human in Utazora.', ...(decision.interrupt ? { interrupt: true } : {}) };
    this.writeJson({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    return true;
  }

  interrupt() {
    if (!this.alive) return false;
    this.denyAllPending({ behavior: 'deny', message: 'Interrupted by the human.', interrupt: true });
    // Without cancel_queued, waiting messages would still run after the stop. The answer lists them under
    // `cancelled`: https://code.claude.com/docs/en/agent-sdk/typescript#sdkcontrolinterruptresponse
    this.#sendControl({ subtype: 'interrupt', ...(this.steers.size ? { cancel_queued: true } : {}) });
    return true;
  }

  #cachedWindow(model) {
    const report = this.reportedContext;
    return report && this.sessionId && report.sessionId === this.sessionId && report.model === model && report.context === this.contextMode
      ? report.contextWindow : 0;
  }

  #observeUsage({ model: reportedModel, usage, id }, phase = 'assistant') {
    // Claude Code signs its own notices, such as a used-up plan, with this name.
    if (reportedModel && reportedModel !== '<synthetic>' && reportedModel !== this.activeModel) {
      this.activeModel = reportedModel;
      this.lastStepUsage = null;
    }
    if (!usage && (phase !== 'assistant' || this.lastStepUsage)) return;
    const delta = phase === 'delta';
    const hasInput = hasInputUsage(usage);
    const sample = delta || !hasInput ? { ...this.lastStepUsage, ...usage } : { ...usage };
    const model = this.activeModel || this.config.model || '';
    this.emit('response_usage', { source: 'claude-message', id: id || this.currentMessageId, anonymous: this.anonymous, model, usage: delta ? sample : usage, delta, streaming: phase !== 'assistant' });
    // An output-only response belongs in the ledger, but cannot establish context size.
    if (!hasInput && !this.lastStepUsage) return;
    this.lastStepUsage = sample;
    emitUsageEvent(this, { model, usage: this.lastStepUsage, pricingOpts: { provider: 'claude', context: this.contextMode }, contextWindow: this.#cachedWindow(model), additiveCache: true });
  }

  #onEvent(ev) {
    if (this.held) { this.held.push(ev); return; }
    if (this.sessionId && ev.session_id && ev.session_id !== this.sessionId &&
        ['assistant', 'stream_event', 'result'].includes(ev.type)) return;
    // Helpers share the transport. Count only final messages tied to a known
    // tool in this turn. Never use child text or context as parent output.
    const child = ev.parent_tool_use_id || ev.event?.parent_tool_use_id || ev.message?.parent_tool_use_id;
    if (child && ['stream_event', 'assistant', 'result', 'system'].includes(ev.type)) {
      const msg = ev.message;
      if (this.busy && ev.type === 'assistant' && this.sessionId && ev.session_id === this.sessionId &&
          ['Agent', 'Task'].includes(this.toolNames.get(child)) && typeof msg?.id === 'string' && msg.id && msg.usage) {
        this.emit('response_usage', { source: 'claude-message', child, id: msg.id, model: msg.model, usage: msg.usage });
      }
      return;
    }
    if (ev.type === 'result') {
      if (ev.uuid && this.costCounter.seen.has(ev.uuid)) return;
      if (!this.busy) {
        if (identifier(ev.uuid)) this.costCounter.seen.add(ev.uuid);
        return;
      }
      if (!terminal(ev, this)) {
        this.emit('unverified', 'Ambiguous Claude result; waiting for terminal evidence.');
        return;
      }
      if (ev.uuid && this.acceptEvent?.(this.sessionId, 'result', ev.uuid) === false) return;
      if (!ev.uuid && this.acceptEvent && ev.usage) {
        // A repeated result supported only by anonymous counters cannot prove a new turn ended.
        const signature = crypto.createHash('sha256').update(JSON.stringify([
          this.activeModel, this.contextMode, ev.result, counters.map(k => ev.usage[k]), ev.modelUsage, ev.total_cost_usd,
        ])).digest('hex');
        if (this.acceptEvent(this.sessionId, 'legacy-result', signature) === false && !this.parentOutput &&
            this.turnText.length === this.streamOffset) {
          this.emit('unverified', 'Repeated anonymous Claude result; waiting for terminal evidence.');
          return;
        }
      }
    } else if (['system','assistant','stream_event'].includes(ev.type)) {
      // An explicitly forked conversation announces its new session on the first init.
      const fork = ev.type === 'system' && ev.subtype === 'init' && this.forkOf && this.sessionId === this.forkOf;
      if ('session_id' in ev && (!identifier(ev.session_id) || (!fork && this.sessionId && ev.session_id !== this.sessionId))) return;
      if (ev.type !== 'system' && !this.busy) return;
    }
    // Reject old output before it can update a draft, tool, steer or cost counter.
    const session = this.sessionId || ev.session_id;
    const start = ev.type === 'stream_event' && ev.event?.type === 'message_start';
    if (start || ev.type === 'assistant') {
      const id = (start ? ev.event : ev).message?.id;
      const skip = id && session && !this.messages.has(id) && this.acceptEvent?.(session, 'message', id) === false;
      if (start) this.skipStream = skip;
      if (skip) return;
      if (id) this.messages.add(id);
      if (!start) {
        if (identifier(ev.uuid)) {
          if (this.assistantIds.has(ev.uuid) || (session && this.acceptEvent?.(session, 'assistant', ev.uuid) === false)) return;
          this.assistantIds.add(ev.uuid);
        }
        this.parentOutput = true;
      }
    }
    if (this.skipStream && ev.type === 'stream_event') {
      if (ev.event?.type === 'message_stop') this.skipStream = false;
      return;
    }
    if (this.adopted && ev.type !== 'control_response') clearTimeout(this.adoptTimer);
    if (this.steers.size) this.#noteRead(ev);
    switch (ev.type) {
      case 'system':
        if (typeof ev.claude_code_version === 'string' && /^[0-9.]+$/.test(ev.claude_code_version)) this.adapterVersion = ev.claude_code_version;
        if (ev.subtype === 'compact_boundary' && this.busy && (!ev.session_id || ev.session_id === this.sessionId)) {
          this.lastStepUsage = null;
          this.streamingMessage = false;
          this.emit('context_compacted', { automatic: ev.compact_metadata?.trigger === 'auto' });
        } else if (ev.subtype === 'init') {
          this.sessionId = ev.session_id || this.sessionId;
          if (ev.model) this.activeModel = ev.model;
          this.cliVersion = ev.claude_code_version || this.cliVersion || 'unknown';
          this.emit('session', {
            sessionId: this.sessionId, model: ev.model || '', tools: ev.tools || [], reportedContext: this.reportedContext,
            inventory: {
              version: ev.claude_code_version || '', model: ev.model || '', cwd: ev.cwd || '', permissionMode: ev.permissionMode || '',
              tools: ev.tools || [], mcpServers: (ev.mcp_servers || []).map((m) => ({ name: m.name, status: m.status })),
              skills: ev.skills || [], plugins: (ev.plugins || []).map((p) => p.name || p), agents: ev.agents || [],
              memory: ev.memory_paths || null, at: new Date().toISOString(),
            },
          });
          if (this.busy) this.emit('steerable'); // canSteer is known from here on
        }
        return;

      case 'stream_event': {
        const e = ev.event || {};
        if (e.type === 'message_start') {
          this.lastStepUsage = null;
          this.parentOutput = false;
          this.streamOffset = this.turnText.length;
          this.streamingMessage = true;
          this.anonymous = !e.message?.id;
          this.streamUsage = e.message?.usage;
          this.currentMessageId = e.message?.id || crypto.randomUUID();
          this.currentTextBlockKey = null;
          this.#observeUsage(e.message || {}, 'start');
        } else if (e.type === 'message_stop') {
          if (this.streamingMessage) this.parentOutput = true;
          this.streamingMessage = false;
        } else if (e.type === 'message_delta' && e.usage && this.streamingMessage) {
          this.#observeUsage(e, 'delta');
        } else if (e.type === 'content_block_start') {
          const cb = e.content_block || {};
          const blockKey = e.index !== undefined ? `${this.currentMessageId || 'msg'}:${e.index}` : null;
          if (cb.type === 'text') this.currentTextBlockKey = blockKey;
          else if (cb.type === 'tool_use') {
            this.lastEmittedTool = true;
            const id = cb.id || crypto.randomUUID().slice(0, 10);
            const name = cb.name || 'tool';
            const input = cb.input && typeof cb.input === 'object' ? cb.input : {};
            this.startedToolIds.add(id);
            this.toolStartedAt.set(id, Date.now());
            this.toolNames.set(id, name);
            this.emit('tool', { id, name, input, summary: summarizeToolInput(name, input) });
          } else if (cb.type === 'thinking') {
            this.inThinkingBlock = true;
            this.currentThinking = String(cb.thinking || '');
          }
        } else if (e.type === 'content_block_delta') {
          if (identifier(ev.uuid)) {
            if (this.deltaIds.has(ev.uuid)) return;
            this.deltaIds.add(ev.uuid);
          }
          if (e.delta?.type === 'text_delta') {
            if (this.currentMessageId) this.textSeenForMessage.add(this.currentMessageId);
            this.emitText(e.delta.text, e.index !== undefined ? `${this.currentMessageId || 'msg'}:${e.index}` : this.currentTextBlockKey);
          } else if (e.delta?.type === 'thinking_delta') {
            const delta = String(e.delta.thinking ?? e.delta.text ?? '');
            if (delta) { this.inThinkingBlock = true; this.currentThinking += delta; this.turnThinking += delta; this.emit('thinking_delta', { delta }); }
          }
        } else if (e.type === 'content_block_stop') {
          if (e.index !== undefined && this.currentTextBlockKey === `${this.currentMessageId || 'msg'}:${e.index}`) this.currentTextBlockKey = null;
          if (this.inThinkingBlock) {
            this.inThinkingBlock = false;
            if (this.currentThinking.trim()) this.emit('thinking', { text: this.currentThinking });
            this.currentThinking = '';
          }
        }
        return;
      }

      case 'assistant': {
        const msg = ev.message || {};
        // The assistant summary may omit a streamed ID. Equal counts alone
        // do not justify dropping a distinct answer or changing its model.
        const text = !msg.id && (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
        const summary = !msg.id && (!msg.model || msg.model === this.activeModel) &&
          (!text || this.turnText.length === this.streamOffset || text === this.turnText.slice(this.streamOffset).trimStart()) &&
          (this.streamingMessage || (this.streamUsage && matchingUsage(this.lastStepUsage, msg.usage, true)));
        this.streamUsage = null;
        if (msg.id ? msg.id !== this.currentMessageId : !summary && (hasInputUsage(msg.usage) || text)) {
          this.streamingMessage = false;
          this.anonymous = !msg.id;
          this.currentMessageId = msg.id || crypto.randomUUID();
          this.lastStepUsage = null;
        }
        this.#observeUsage(msg);
        for (let idx = 0; idx < (msg.content || []).length; idx++) {
          const block = msg.content[idx];
          if (block.type === 'text' && !this.textSeenForMessage.has(msg.id || this.currentMessageId)) this.emitText(block.text, msg.id ? `${msg.id}:${idx}` : null);
          else if (block.type === 'thinking' && block.thinking && !this.turnThinking) { this.turnThinking = String(block.thinking); this.emit('thinking', { text: this.turnThinking }); }
          else if (block.type === 'tool_use') {
            this.lastEmittedTool = true;
            if (block.id && block.name) this.toolNames.set(block.id, block.name);
            const update = Boolean(block.id && this.startedToolIds.has(block.id));
            if (block.id && !this.toolStartedAt.has(block.id)) this.toolStartedAt.set(block.id, Date.now());
            this.emit('tool', { id: block.id, name: block.name, input: block.input, summary: summarizeToolInput(block.name, block.input), update });
          }
        }
        return;
      }

      case 'user':
        for (const block of ev.message?.content || []) {
          if (block?.type !== 'tool_result') continue;
          const content = Array.isArray(block.content) ? block.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : String(block.content ?? '');
          const id = block.tool_use_id || '';
          if (content) this.emit('output', { id, tool: this.toolNames.get(id) || 'tool', stream: block.is_error ? 'stderr' : 'stdout', text: content });
          emitToolResult(this, { id, ok: !block.is_error, text: content, durationMs: toolDuration(this.toolStartedAt, id) });
        }
        return;

      case 'control_request': {
        const req = ev.request || {};
        if (req.subtype === 'can_use_tool') {
          const record = { requestId: ev.request_id, toolName: req.tool_name, input: req.input || {}, suggestions: req.permission_suggestions || [], reason: req.decision_reason || req.description || '', toolUseId: req.tool_use_id || null };
          this.pendingPermissions.set(ev.request_id, record);
          this.emit('permission', { ...record, summary: summarizeToolInput(req.tool_name, req.input) });
        } else {
          this.writeJson({ type: 'control_response', response: { subtype: 'error', request_id: ev.request_id, error: `Utazora does not handle '${req.subtype}'` } });
        }
        return;
      }

      case 'result': {
        if (this.adopted && !readUuids(ev).includes(this.adopted)) return this.#awaitAdopted(); // the end of another turn
        this.adopted = '';
        const carried = [...this.steers.values()].filter((s) => !s.read && !s.cancelled).map((s) => s.id);
        for (const [uuid, s] of this.steers) if (s.read || s.cancelled) this.steers.delete(uuid);
        this.held = carried.length ? [] : null;
        this.busy = false;
        // No UUID means no replay detection. Resume on a different transport.
        this.tagged = !!ev.uuid;
        this.retireTransport = !this.tagged;
        const model = this.activeModel || this.config.model || '';
        const pricingOpts = { provider: 'claude', context: this.contextMode };
        const cached = this.#cachedWindow(model);
        const reported = resolveContextWindow(model, pricingOpts, reportedWindow(ev.modelUsage, model));
        const window = reported.contextWindowSource === 'provider' || !cached ? reported : resolveContextWindow(model, pricingOpts, cached);
        if (model && this.sessionId && window.contextWindowSource === 'provider' && window.contextWindow !== cached) {
          this.reportedContext = { sessionId: this.sessionId, model, context: this.contextMode, contextWindow: window.contextWindow };
          this.emit('session', { sessionId: this.sessionId, model, reportedContext: this.reportedContext });
        }
        const costCounter = this.costCounter.observe(ev.total_cost_usd, ev.uuid);
        costCounter.id = ev.uuid;
        if (costCounter.basis === 'replay') return;
        const reportedCost = costCounter.delta;
        const lastStepUsage = this.lastStepUsage;
        this.#resetTurn(true);
        const extraErrors = Array.isArray(ev.errors) ? ev.errors.map((e) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e))).filter(Boolean).join('; ') : '';
        const refused = ev.api_error_status === 429;
        const failed = refused || ev.is_error || errors.has(ev.subtype) || ['refusal','max_tokens','model_context_window_exceeded'].includes(ev.stop_reason);
        const error = failed ? [typeof ev.result === 'string' ? ev.result.trim() : '', extraErrors].filter(Boolean).join(' — ') || String(ev.stop_reason || ev.subtype || 'error') : null;
        this.emit('turn_end', {
          ok: !failed, limitReached: Boolean(failed) && (refused || this.limitReached), resultText: typeof ev.result === 'string' ? ev.result : '',
          costCounter, costUsd: reportedCost ?? estimateTurnCost(model, ev.usage, pricingOpts),
          usage: ev.usage || null, lastStepUsage, clientModels: clientModels(ev.modelUsage),
          ...window,
          model, sessionId: this.sessionId, error, denials: ev.permission_denials || [], carried,
        });
        this.#askUsage(Boolean(error));
        return;
      }

      case 'rate_limit_event': {
        const said = readClaudeEvent(ev.rate_limit_info);
        if (!said) return;
        if (said.reached || said.allowed !== undefined) this.limitReached = Boolean(said.reached);
        this.emit('limits', said);
        return;
      }

      case 'control_response':
        if (this.usageAsk.id && ev.response?.request_id === this.usageAsk.id) {
          this.usageAsk.id = '';
          this.usageAsk.off = ev.response.subtype === 'error';
          const said = readClaudeUsage(ev.response.response);
          if (said) this.emit('limits', said);
          return;
        }
        for (const uuid of ev.response?.response?.cancelled || []) if (this.steers.has(uuid)) this.steers.get(uuid).cancelled = true;
        if (ev.response?.subtype === 'error' || ev.response?.error) {
          this.emit('log', { stream: 'warning', text: `Claude control error: ${String(ev.response.error || JSON.stringify(ev.response)).slice(0, 400)}` });
        }
        return;

      default:
        return;
    }
  }
}
