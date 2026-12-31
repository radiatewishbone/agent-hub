import { api } from './api.js';
import { escHtml as esc } from './escape.js';
import { t, tn } from './i18n.js';
import { formatDur } from './views.js';

const $ = (id) => document.getElementById(`pf${id}`);
const dialog = () => document.getElementById('performanceDialog');
const number = (value) => (value == null ? '—' : Number(value).toLocaleString());
const usd = (value) => (value == null ? '—' : `$${Number(value).toFixed(value < 0.01 ? 6 : 2)}`);
const pct = (value) => (value == null ? '—' : `${number(value)}%`);
const duration = (ms) => (ms == null ? '—' : formatDur(ms));
const endpoint = '/api/runner/performance';
const empty = (text) => `<p class="pf-note">${esc(text)}</p>`;
function stateLabel(state) {
  const names = {
    running: t('running'),
    paused: t('paused'),
    queued: t('queued'),
    'waiting for approval': t('waiting for approval'),
    completed: t('completed'),
    failed: t('failed'),
    rejected: t('rejected'),
    cancelled: t('cancelled'),
    unknown: t('unknown'),
  };
  return names[state] || state;
}

const stat = (label, value) => `<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
const sum = (rows, k) => (rows.some((r) => r[k] != null) ? rows.reduce((n, r) => n + (r[k] ?? 0), 0) : null);
const table = (cols, rows) =>
  `<div class="pf-table" tabindex="0" role="region" aria-label="${t('Scrollable data')}"><table><thead><tr>${cols.map((c) => `<th scope="col">${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const pairs = (entries) =>
  `<dl>${Object.entries(entries)
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v ?? '—')}</dd></div>`)
    .join('')}</dl>`;
const meter = (value) =>
  value == null
    ? '—'
    : `<meter min="0" max="100" high="85" optimum="40" value="${Number(value)}" aria-label="${t('Context percent')}"></meter> ${pct(value)}`;
const ageLabel = (ms) => (ms == null ? '—' : `<time data-age="${Date.now() - ms}">${duration(ms)}</time>`);
let data,
  currentHash,
  timer,
  tick,
  generation = 0,
  initialized = false;

function capacity({ slots, agents, waiting, memory_cap, paused, shutdown = [] }) {
  const head = `<h3>${t('Execution capacity')}${paused ? ' · ' + t('Paused') : ''}</h3>`;
  const holds = shutdown.map(s => `<p class="pf-alert">${esc(s.incomplete ? t('Incomplete workspace record') : s.effects ? t('Workspace held') : t('Stop unconfirmed'))} · @${esc(s.agent)} · ${esc(s.run)}. ${esc(s.effects
    ? t('Provider released. Check surviving tools and Git before reuse.')
    : t('Capacity held. Inspect the original process and folder before retrying.'))} ${esc(t('If still held after restart, reconcile offline.'))}</p>`).join('');
  if (!agents.length) return head + holds + empty(t('No managed agents yet. External connections do not consume runner slots.'));
  const labels = {
    'one per shared sign-in': t('one per shared sign-in'),
    'one per enabled agent': t('one per enabled agent'),
    serialized: t('serialized'),
    'room paused': t('room paused'),
    'memory pause': t('memory pause'),
    disabled: t('disabled'),
    'authentication required': t('authentication required'),
    'budget paused': t('budget paused'),
    'preparing context': t('preparing context'),
    'agent busy': t('agent busy'),
    'memory capacity': t('memory capacity'),
    'provider capacity': t('provider capacity'),
    available: t('available'),
    blocked: t('blocked'),
    'capacity-constrained': t('capacity-constrained'),
    busy: t('busy'),
  };
  const cards = slots
    .map(
      (s) => `<div><b>${esc(s.provider)}</b> <strong>${s.occupied} / ${s.capacity}</strong> ${t('occupied')}
    <small>${esc(labels[s.policy] || s.policy)} · ${t('{n} waiting', { n: s.waiting })}</small></div>`,
    )
    .join('');
  const lines = agents
    .map((a) => {
      const w = waiting.find((q) => q.agent_id === a.agent_id);
      const state = a.state;
      const label = a.task
        ? t('Task r{revision} · {state}', { revision: a.revision, state: stateLabel(a.stop || state) })
        : labels[state] || stateLabel(state);
      return `<div class="pf-agent"><b>@${esc(a.agent_id)}</b><span class="pf-state" data-state="${esc(state)}">${esc(label)}</span>
      <span>${w ? `#${w.position} · ${ageLabel(w.wait_ms)}` : a.context != null ? t('Context {percent}', { percent: pct(a.context) }) : a.elapsed_ms != null ? ageLabel(a.elapsed_ms) : esc(a.provider)}</span></div>`;
    })
    .join('');
  const blocked = waiting.filter((w) => w.reason === 'provider capacity');
  const note = blocked.length
    ? `<p class="pf-alert">${t('{n} waiting for {provider} capacity · oldest {age}', { n: blocked.length, provider: esc(blocked[0].provider), age: ageLabel(blocked[0].wait_ms) })}</p>`
    : '';
  return `${head}${holds}<div class="pf-cap">${cards}</div>${memory_cap != null ? empty(t('Memory limit: {n} total slots', { n: memory_cap })) : ''}
    <div class="pf-grid">${lines}</div>${note}${
      waiting.length
        ? `<details><summary>${tn(waiting.length, 'Inspect {n} waiting assignment', 'Inspect {n} waiting assignments')}</summary>
    ${table(
      [t('Agent'), t('Room'), t('Message'), t('Provider position'), t('Age'), t('Blocking reason')],
      waiting.map((w) => [
        esc(w.agent_id),
        esc(w.channel),
        w.trigger_seq ? `#${w.trigger_seq}` : t('Task'),
        w.position,
        ageLabel(w.wait_ms),
        esc(labels[w.reason] || w.reason || t('unknown')),
      ]),
    )}
    ${empty(t('Position is by admission time within this provider. The scheduler can start another eligible agent first.'))}</details>`
        : ''
    }`;
}

function requestHistory(rows = []) {
  const panel = $('Requests');
  const expanded = panel.querySelector('details')?.open;
  const focus = panel.contains(document.activeElement) ? document.activeElement.id : '';
  panel.hidden = !rows.length;
  if (!rows.length) {
    panel.replaceChildren();
    if (focus) $('Close').focus({ preventScroll: true });
    return;
  }
  const outcomes = {
    pending: t('Awaiting relay decision'), edited: t('Request edited'), dropped: t('Relay dropped'),
    waiting: t('Waiting'), completed: t('Completed'), refused: t('Refused'), failed: t('Failed'),
    handed_off: t('Handed off'), stopped: t('Stopped'), unknown: t('Unconfirmed'),
  };
  const edits = rows.filter(r => r.outcome === 'edit_not_sent').length;
  const notice = edits ? ' · ' + tn(edits, '{n} edit did not start a turn', '{n} edits did not start a turn') : '';
  panel.innerHTML = `<details ${expanded ? 'open' : ''}><summary id="pfRequestSummary">${t('Recent requests · {count}', { count: rows.length })}${esc(notice)}</summary>
    <p class="pf-note">${t('Check the original request and reply before deciding what to do next. A completed run or approved relay does not establish approval of the work.')}</p>
    <div class="pf-routes">${rows.map(r => {
      const view = (seq, label) => `<button type="button" class="btn-secondary btn-xs" id="pfRequest-${r.request}-${esc(r.agent)}-${seq}" data-seq="${seq}" data-channel="${esc(r.channel)}">${esc(label)}</button>`;
      const participants = `#${esc(r.channel)} · @${esc(r.requester)} → @${esc(r.agent)}`;
      if (r.outcome === 'edit_not_sent') return `<article>${participants}<br>
        <strong>${t('Edited before the turn started')}</strong>
        <small>${esc(t('The queued turn never ran. If the correction is still needed, send a new message to @{agent}.', { agent: r.agent }))}</small>
        ${view(r.request, t('Review edit #{seq}', { seq: r.request }))}
      </article>`;
      return `<article>${participants}<br>
        <strong>${esc(outcomes[r.outcome] || outcomes.unknown)}</strong> ${esc(r.reason === 'plan_wait' && r.start_at ? t('Scheduled retry') + ' · ' + new Date(r.start_at).toLocaleString() : r.reason === 'review_applied' ? t('Review applied by owner') : r.reason || '')}
        <small>${r.requested_revision ? esc(t('Requested revision {revision}',{revision:r.requested_revision})) + '<br>' : ''}
        ${r.relay_status ? esc(t('Relay · {status}',{status:r.relay_status})) + '<br>' : ''}
        ${esc(r.run || t('No linked run'))}<br>${esc(t('Return delivery · {status}', {status:r.return_path}))}</small>
        ${view(r.request, t('Request #{seq}', {seq:r.request}))} ${r.reply ? view(r.reply, t('Reply #{seq}', {seq:r.reply})) : ''}
      </article>`;
    }).join('')}</div></details>`;
  if (focus) (document.getElementById(focus) || $('RequestSummary')).focus({ preventScroll: true });
}

function usage() {
  const key = $('Sort').value;
  const rows = data.totals
    .filter((r) => !$('Agent').value || r.agent_id === $('Agent').value)
    .sort((a, b) => (b[key] ?? -1) - (a[key] ?? -1));
  if (!rows.length) return empty(t('No settled usage for this selection. Calls in progress are not included.'));
  const total = (field) => sum(rows, field);
  const stats =
    stat(t('Input tokens'), number(total('input'))) +
    stat(t('Output'), number(total('output'))) +
    stat(t('Model calls'), number(total('calls'))) +
    stat(t('Tools'), number(total('tools'))) +
    stat(t('Known USD'), usd(total('usd')));
  const bySession = $('Group').value === 'session';
  return (
    `<div class="pf-stats">${stats}</div>` +
    table(
      [
        bySession ? t('Agent · Session') : t('Agent'),
        t('Input'),
        t('Cached'),
        t('Uncached'),
        t('Writes'),
        t('Output'),
        t('Reasoning'),
        t('Calls'),
        t('Tools'),
        t('Peak'),
        t('Compacts'),
        t('Reported'),
        t('Estimated'),
        t('Observed'),
      ],
      rows.map((r) => [
        `<b>@${esc(r.agent_id)}</b>${bySession ? ` <small title="${esc(r.session_id)}">${esc(r.session_id?.slice(-10) || t('unlinked'))}</small>` : ''}`,
        ...['input', 'cached', 'uncached', 'created', 'output', 'reasoning', 'calls', 'tools'].map((k) => number(r[k])),
        meter(r.peak),
        number(r.compactions),
        usd(r.reported),
        usd(r.estimated),
        `${r.observed} / ${r.runs}`,
      ]),
    ) +
    empty(
      t(
        '{observed} of {runs} retained runs have response details across rooms. {priced} have a price. A dash means unavailable. Output includes reasoning.',
        {
          observed: number(total('observed')),
          runs: number(total('runs')),
          priced: number(total('priced')),
        },
      ),
    )
  );
}

function waitSummary(r) {
  if (!r.waits?.length) return '';
  const labels = {
    workspace_effects: t('Workspace held'), unobserved: t('Before the first observation'), paused: t('Agents paused'), memory_pause: t('Paused for memory'),
    agent_busy: t('Agent busy'), memory_capacity: t('Memory limit'), provider_capacity: t('Another turn on the same login'),
    earlier_request: t('Behind an earlier request'), none_known: t('No known blocker'), more_changes: t('Later changes not recorded'),
  };
  const end = r.eligible_at || r.completed_at || r.ended_at || new Date().toISOString();
  const totals = new Map();
  for (const [i, w] of r.waits.entries()) {
    const elapsed = Date.parse(r.waits[i + 1]?.from || end) - Date.parse(w.from);
    if (Number.isFinite(elapsed)) totals.set(w.reason, (totals.get(w.reason) || 0) + Math.max(0, elapsed));
  }
  const rows = [...totals].filter(([k, ms]) => !['none_known', 'unobserved'].includes(k) || ms >= 1000);
  return rows.length ? empty(rows.map(([k, ms]) => `${labels[k] || k} ${duration(ms)}`).join(' · ')) : '';
}

function details(r) {
  const a = r.accounting;
  const stages = [
    [t('Received'), r.received_at],
    [t('Queued'), r.queued_at],
    [t('Eligible'), r.eligible_at],
    [t('Preparing'), r.execution_at],
    [t('Sent'), r.dispatched_at],
    [t('First response'), r.first_response_at],
    [t('Published'), r.published_at],
    [t('Ended'), r.completed_at || r.ended_at],
  ];
  const timeline = `<ol>${stages.map(([k, v]) => `<li class="${v ? 'pf-set' : ''}" title="${esc(v)}">${k}<small>${v ? esc(new Date(v).toLocaleTimeString()) : '—'}</small></li>`).join('')}</ol>` + waitSummary(r);
  if (!a)
    return (
      timeline +
      (r.legacy
        ? empty(t('Older record with incomplete coverage. Original values follow.')) +
          pairs({ [t('Input')]: r.legacy.input, [t('Output')]: r.legacy.output, USD: r.legacy.usd })
        : empty(r.reason || t('No settled measurements.')))
    );
  const c = a.current;
  return (
    timeline +
    pairs({
      [t('Model')]: r.model,
      [t('Adapter')]: r.adapter,
      [t('Source')]: a.source,
      [t('Coverage')]: a.coverage,
      [t('Session')]: r.session,
      [t('Input / output')]: `${number(a.input)} / ${number(a.output)}`,
      [t('Cached / writes')]: `${number(a.cached)} / ${number(a.created)}`,
      [t('Context at end')]: `${pct(c?.pct)} · ${number(c?.used)} / ${number(c?.window)}`,
      [t('Window source')]: c?.source,
      [t('Headroom')]: c?.window && c.used != null ? number(Math.max(0, c.window - c.used)) : null,
      [t('Peak')]: pct(a.peak?.pct),
      [t('Compactions')]: a.compactions,
      [t('Cost')]: `${usd(a.cost.usd)} · ${a.cost.source}`,
      [t('Basis')]: a.cost.basis,
      [t('USD / 1M · in / cached / write / out')]: a.cost.rates
        ? [a.cost.rates.input, a.cost.rates.cached, a.cost.rates.write, a.cost.rates.output].join(' / ')
        : a.cost.mixed
          ? t('Mixed · see response events')
          : null,
      [t('Rate estimate')]: usd(a.cost.estimated),
      [t('Cache split')]: a.cost.missingCache ? t('Incomplete · missing reads priced as regular input') : null,
    }) +
    (a.gaps.length ? empty(a.gaps.join(' · ')) : '') +
    (a.clientModels?.length
      ? empty(t('Client-reported tokens by model (up to 32). These unverified counts may span turns. They are excluded from totals and pricing. A dash means unknown.')) +
        table(
          [t('Model'), t('Input excluding cache'), t('Cache reads'), t('Cache writes'), t('Output')],
          a.clientModels.map((m) => [
            esc(m.model),
            number(m.inputTokens),
            number(m.cacheReadInputTokens),
            number(m.cacheCreationInputTokens),
            number(m.outputTokens),
          ]),
        )
      : '') +
    (a.tools
      ? table(
          [t('Tool'), t('Calls'), t('Errors'), t('Pending'), t('Empty'), t('Conflicts'), t('Timed ms')],
          Object.entries(a.families).map(([name, f]) => [
            esc(name),
            f.calls,
            f.errors,
            f.pending,
            f.empty,
            f.conflicts,
            f.timed ? number(f.ms) : '—',
          ]),
        )
      : '') +
    `<div class="pf-events"></div><button type="button" class="btn-secondary btn-xs" data-inspect="${esc(r.id)}">${t('Inspect events')}</button>`
  );
}

function history(rows) {
  return (
    rows
      .map(
        (
          r,
        ) => `<details data-row="${esc(r.id)}"><summary><b>@${esc(r.agent_id)}</b>${r.former ? ' · ' + t('Former instance') : ''} · ${esc(r.channel)} #${number(r.trigger_seq)} · ${esc(stateLabel(r.state))} · ${t('waited {time}', { time: duration(r.wait_ms) })}
    <small>${
      r.accounting
        ? [
            tn(r.accounting.calls, '{n} call', '{n} calls'),
            tn(r.accounting.tools, '{n} tool', '{n} tools'),
            t('{percent} peak', { percent: pct(r.accounting.peak?.pct) }),
          ].join(' · ')
        : ''
    }${r.accounting ? ' · ' : ''}${t('Executor')} ${esc(r.executor || t('unknown'))}</small></summary></details>`,
      )
      .join('') || empty(t('No runs recorded.'))
  );
}

function runtimeInfo(runtime) {
  const stale =
    runtime.diverged ||
    (currentHash?.() && runtime.assets !== currentHash()) ||
    (runtime.desktop && runtime.desktop !== runtime.server);
  $('Warning').innerHTML = stale
    ? `<p class="pf-alert">${t('Version mismatch. Server versions, declared assets or disk builds differ. Verify before comparing totals.')}</p>`
    : '';
  $('Build').innerHTML =
    pairs({
      [t('Server')]: runtime.server,
      [t('Started')]: runtime.started,
      [t('Revision')]: runtime.revision,
      [t('Loaded')]: runtime.build,
      [t('Disk')]: runtime.disk,
      [t('CLI')]: runtime.cli,
      [t('Desktop')]: runtime.desktop,
      [t('Assets declared at startup')]: runtime.assets,
      [t('Assets declared at connect')]: currentHash?.(),
      [t('Transcript')]: runtime.transcript,
      [t('Accounting')]: runtime.accounting,
    }) +
    empty(
      t(
        'Only detected versions are shown. Estimates use local model rates, not subscription bills. Unknown costs are excluded. Observed means available response events, not proof of provider completeness.',
      ),
    );
}

function routing(snapshot) {
  const panel = $('Routing');
  if (!snapshot) {
    panel.replaceChildren();
    return;
  }
  const { rows, mode, modes, failures } = snapshot;
  const auditOpen = panel.querySelector('.pf-audit')?.open;
  const expanded = panel.querySelector('.pf-receipts')?.open;
  const focus = panel.contains(document.activeElement) ? document.activeElement.id : null;
  const btn = (key, text, i) =>
    `<button id="pfRoute-${key}-${rows[i].id}" class="btn-secondary btn-xs" data-operation="${key}" data-index="${i}">${esc(text)}</button>`;
  const count = (k) => rows.filter((d) => d[k] === 'queued').length;
  const reads = data.history.flatMap((h) =>
    Object.entries(h.accounting?.families || {})
      .filter(([name]) => /hub_(read|wait)$/.test(name))
      .map(([, v]) => v),
  );
  panel.innerHTML = `<div class="pf-controls"><h3>${t('Routing')} · ${esc(mode)}</h3>
    ${modes.map((m) => `<button id="pfMode-${esc(m)}" data-routing="${esc(m)}" class="btn-secondary btn-xs" aria-pressed="${mode === m}" ${mode === m ? 'disabled' : ''}>${esc(m)}</button>`).join('')}</div>
    ${snapshot.audit?.length ? `<details class="pf-audit" ${auditOpen ? 'open' : ''}><summary id="pfAuditSummary">${t('Mode history')}</summary>${snapshot.audit.map((a) => `<p>${esc(a.at)} · ${esc(a.mode)} · ${t('local owner')}</p>`).join('')}</details>` : ''}
    ${failures ? `<p class="pf-alert">${t('Partial coverage · {count} diagnostic failures since startup', { count: number(failures) })}</p>` : ''}
    ${mode === 'off' && !rows.length ? '' : empty(mode === 'shadow' ? t('Shadow records proposals only. Actual delivery is unchanged.') : t('Recording off · past decisions retained.'))}
    ${
      rows.length
        ? `<details class="pf-receipts" ${expanded ? 'open' : ''}><summary id="pfRouteSummary">${number(count('actual'))} admitted · ${number(count('proposed'))} proposed · ${number(sum(rows, 'starts'))} started</summary>
    ${empty(`Last ${rows.length} managed decisions · ${rows.filter((r) => r.intent === 'action').length} explicit actions · ${rows.filter((r) => r.replies > 1).length} with multiple replies. Missed actions and semantic duplicates unknown. Loaded runs: ${sum(reads, 'empty') ?? '—'} empty reads/waits.`)}
    <div class="pf-routes">${rows
      .map((r, i) => {
        const actions = [btn('view', t('View message'), i)];
        if (!r.changed && !r.reclaimed) {
          if (r.requestable)
            actions.push(btn('request', t('Request action'), i));
          if (r.retirable) actions.push(btn('consume', t('Apply PASS and remove queued copy'), i));
          if (r.decision && r.scopeCurrent && !r.appliedElsewhere && !r.closed_at)
            actions.push(r.applied_at ? btn('close', t('Close receipt'), i) : btn('apply', t('Mark applied'), i));
        }
        return `<article><b>#${r.seq} · ${esc(r.channel)} → @${esc(r.agent)}</b> ${esc(r.intent || '')} ${esc(r.artifact || '')}
        <small>${esc(r.mode)} · ${esc((r.reason || '').replaceAll('_', ' '))} · ${esc(r.policy)}${r.parent ? ' · after #' + r.parent : ''}${r.root && r.root !== r.seq ? ' · thread #' + r.root : ''}</small>
        Actual: ${esc(r.actual)} · Proposed: ${esc(r.proposed)}
        <small>${[r.inbox ? 'inbox' : '', r.waiter ? 'waiter' : '', r.external === 'bus' ? 'bus' : r.external ? 'Auto-Wake: ' + r.external.replaceAll('_', ' ') : '', r.read_at && !r.changed ? 'read via MCP' : '', r.recoverable ? 'not started · restart' : r.starts ? 'started' : '', r.replies ? 'replied' : '', r.retired_run ? 'queued copy removed' : '', r.appliedElsewhere ? 'PASS already applied for this revision' : '', r.correction ? 'owner request: ' + r.correction : '', r.changed ? 'changed since posting' : r.closed_at ? 'receipt closed' : r.applied_at ? 'applied' : '', r.reclaimed ? 'former instance' : ''].filter(Boolean).map(esc).join(' · ')}</small>${actions.join(' ')}</article>`;
      })
      .join('')}</div></details>`
        : mode === 'off'
          ? ''
          : empty(t('No managed decisions recorded yet.'))
    }`;
  if (focus) {
    const same = document.getElementById(focus);
    if (same?.disabled) {
      panel.querySelector('[data-routing]:enabled')?.focus({ preventScroll: true });
      return;
    }
    const next = focus.startsWith('pfRoute-apply-') && document.getElementById(focus.replace('pfRoute-apply-', 'pfRoute-close-'));
    const view = document.getElementById(focus.replace(/^pfRoute-\w+-/, 'pfRoute-view-'));
    (same || next || view || $('RouteSummary'))?.focus({ preventScroll: true });
  }
}

async function routeClick({ target }) {
  const { routing: mode, operation, index } = target.dataset;
  if ((!mode && !operation) || target.getAttribute('aria-disabled') === 'true') return;
  const r = data?.routing?.rows[index];
  if (operation && (!r || target.id !== `pfRoute-${operation}-${r.id}`)) return;
  if (operation === 'view' && r) {
    dialog().close();
    document.dispatchEvent(new CustomEvent('routing:open', { detail: { seq: r.seq, channel: r.channel } }));
    return;
  }
  if (operation) {
    const values = { action: target.textContent, seq: r.seq, agent: r.agent, artifact: r.artifact };
    const question = r.artifact
      ? t('{action} for #{seq} → @{agent} at {artifact}?', values)
      : t('{action} for #{seq} → @{agent}?', values);
    const warning = operation === 'consume'
      ? t('Confirm that no conditions remain. This cancels one unstarted turn.')
      : t('This does not resolve other conditions.');
    if (!window.confirm(question + ' ' + warning)) return;
  }
  // Native disabled drops keyboard focus before the panel refreshes.
  target.setAttribute('aria-disabled', 'true');
  try {
    const body = mode ? { mode } : { operation, seq: r.seq, uid: r.uid, channel: r.channel, revision: r.revision,
      ...(operation === 'consume' ? { run: r.retirable } : {}) };
    const result = await api('/api/routing', { method: 'POST', body: JSON.stringify(body) });
    await load(false, true);
    if (result.ok === false) $('Sync').textContent = result.reason || t('Not admitted');
  } catch {
    $('Sync').textContent = t('Not changed · check permissions and refresh');
  } finally {
    target.removeAttribute('aria-disabled');
  }
}

async function load(older = false, verify = false) {
  if (!dialog()?.open || (older && !data?.history.length)) return;
  const id = ++generation;
  const query = new URLSearchParams({ agent: $('Agent').value, group: $('Group').value, verify: verify ? '1' : '0' });
  if (older) query.set('before', data.history.at(-1).cursor);
  try {
    const next = await api(`${endpoint}?${query}`);
    if (id !== generation || !dialog().open) return;
    let hasMore = next.history.length === 50;
    if (older) next.history = data.history.concat(next.history);
    else if (!verify && data?.history.length > 50) {
      const last = next.history.at(-1)?.cursor;
      if (last && data.history.some((h) => h.cursor === last)) {
        next.history.push(...data.history.filter((h) => h.cursor < last));
        hasMore = !$('Older').hidden;
      }
    }
    const names = [...new Set([...next.execution.agents, ...next.totals, ...next.history].map((r) => r.agent_id))].sort();
    const agent = $('Agent').value;
    $('Agent').innerHTML =
      `<option value="">${t('All agents')}</option>` + names.map((n) => `<option>${esc(n)}</option>`).join('');
    $('Agent').value = agent;
    const expanded = $('Live').querySelector('details[open]');
    const focused = $('Live').contains(document.activeElement) ? document.activeElement : null;
    $('Live').innerHTML = capacity(next.execution);
    if (expanded && $('Live').querySelector('details')) $('Live').querySelector('details').open = true;
    if (focused)
      $('Live')
        .querySelector(focused.matches('summary') ? 'summary' : '.pf-table')
        ?.focus({ preventScroll: true });
    if (verify || !data) runtimeInfo(next.runtime);
    const prev = data;
    data = next;
    if (!prev || JSON.stringify(prev.execution.requests) !== JSON.stringify(next.execution.requests)) requestHistory(next.execution.requests);
    if (
      verify ||
      JSON.stringify(prev?.routing) !== JSON.stringify(next.routing) ||
      JSON.stringify(prev?.history) !== JSON.stringify(next.history)
    )
      routing(next.routing);
    if (verify || JSON.stringify(prev?.totals) !== JSON.stringify(next.totals)) $('Usage').innerHTML = usage();
    if (verify || JSON.stringify(prev?.history) !== JSON.stringify(next.history)) {
      const old = new Map([...$('History').querySelectorAll('details[open]')].map((el) => [el.dataset.row, el]));
      $('History').innerHTML = history(next.history);
      for (const el of $('History').querySelectorAll('details')) {
        const open = old.get(el.dataset.row);
        if (open?.querySelector('[data-inspect]')) el.replaceWith(open);
        else if (open) el.open = true;
      }
    }
    $('Older').hidden = !hasMore;
    $('Sync').textContent = t('Updated {time}', { time: new Date().toLocaleTimeString() });
  } catch {
    if (generation === id) $('Sync').textContent = t('Unavailable · data may be stale');
  }
}

async function inspect(button) {
  button.disabled = true;
  try {
    const { events } = await api(
      `${endpoint}?run=${encodeURIComponent(button.dataset.inspect)}&before=${button.dataset.before || ''}`,
    );
    if (!events.length) {
      button.hidden = true;
      if (!button.dataset.before) button.previousElementSibling.innerHTML = empty(t('No retained events.'));
      return;
    }
    button.previousElementSibling.innerHTML = table(
      [t('Observed'), t('Event'), t('Measurement')],
      events.map((e) => [
        esc(new Date(e.observed).toLocaleTimeString()),
        esc(e.kind),
        esc(
          Object.entries(e.data)
            .filter(([k, v]) => v != null && k !== 'session')
            .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(' · '),
        ),
      ]),
    );
    button.previousElementSibling.querySelector('.pf-table').focus({ preventScroll: true });
    button.textContent = t('Earlier events');
    button.hidden = events.length < 100;
    button.dataset.before = events.at(-1)?.id;
  } catch {
    button.textContent = t('Unable to load · retry');
  } finally {
    button.disabled = false;
  }
}

export function openPerformance() {
  const dlg = dialog();
  if (!dlg || document.documentElement.dataset.actorRole !== 'owner') return;
  if (!initialized) {
    initialized = true;
    $('Routing').onclick = routeClick;
    $('Requests').onclick = ({target}) => {
      if (!target.dataset.seq) return;
      dialog().close();
      document.dispatchEvent(new CustomEvent('routing:open', {detail:{seq:Number(target.dataset.seq), channel:target.dataset.channel}}));
    };
    $('Close').onclick = () => dlg.close();
    $('Refresh').onclick = () => load(false, true);
    $('Older').onclick = () => load(true);
    $('Agent').onchange = $('Group').onchange = () => load(false, true);
    $('Sort').onchange = () => {
      if (data) $('Usage').innerHTML = usage();
    };
    $('History').addEventListener(
      'toggle',
      ({ target }) => {
        if (!target.open || target.children.length > 1) return;
        const row = data?.history.find((r) => r.id === target.dataset.row);
        if (row) target.insertAdjacentHTML('beforeend', details(row));
      },
      true,
    );
    $('History').onclick = ({ target }) => {
      if (target.dataset.inspect) inspect(target);
    };
    dlg.onclose = () => {
      clearInterval(tick);
      clearTimeout(timer);
      timer = null;
      generation++;
      data = null;
      $('Older').hidden = true;
      $('Agent').replaceChildren();
      for (const id of ['Usage', 'History', 'Live', 'Routing', 'Requests', 'Build', 'Warning']) $(id).replaceChildren();
    };
  }
  if (dlg.open) return;
  dlg.showModal();
  $('Sync').textContent = t('Loading…');
  load(false, true);
  tick = setInterval(() => {
    if (!document.hidden)
      for (const time of $('Live').querySelectorAll('time')) time.textContent = duration(Date.now() - Number(time.dataset.age));
  }, 1000);
}

export function watchPerformance(es, hash) {
  currentHash = hash;
  for (const event of [
    'ready',
    'message',
    'message_updated',
    'routing_updated',
    'relay_resolved',
    'channels_updated',
    'message_deleted',
    'run_started',
    'run_finished',
    'approval_requested',
    'approval_resolved',
    'runners_updated',
    'run_queue',
    'run_event',
  ]) {
    es.addEventListener(event, (e) => {
      if (event === 'run_event' && !e.data.includes('usage_live') && !e.data.includes('context_compacted')) return;
      if (dialog()?.open && !timer)
        timer = setTimeout(() => {
          timer = null;
          load();
        }, 600);
    });
  }
  es.addEventListener('error', () => {
    if (dialog()?.open) $('Sync').textContent = t('Disconnected · last snapshot');
  });
}
