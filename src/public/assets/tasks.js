import { t, tn } from './i18n.js';
import { api } from './api.js';
import { escHtml } from './escape.js';

const $ = (id) => document.getElementById(`tk${id}`);
const dialog = () => document.getElementById('tasksDialog');
const esc = (s) => escHtml(String(s ?? ''));
const options = (el, rows, value) => {
  el.replaceChildren(...rows.map(([id, name]) => new Option(name, id)));
  if (rows.some(([id]) => id === value)) el.value = value;
};
const attention = (task) =>
  task.status === 'offered' ||
  task.source?.changed ||
  task.review ||
  task.recovery ||
  task.status === 'blocked' ||
  task.blocked.length ||
  task.risks ||
  task.lease?.held ||
  task.lease?.expired ||
  task.pending_stop ||
  (!task.current && task.owner);
const gate = (task) =>
  [
    task.source?.changed ? t('Source changed') + (task.attention_for ? ' · @' + task.attention_for : '') : '',
    task.review ? t('Independent review') : '',
    task.can_write ? t('Write grant active') : t('No write grant'),
    task.risks ? tn(task.risks, '{n} open finding', '{n} open findings') : '',
    task.dependency_issue
      ? t('Check prerequisite evidence')
      : task.blocked.length
        ? t('Waiting for {count}', { count: task.blocked.length })
        : '',
    task.owner && !task.current ? t('Instance unavailable') : '',
    task.lease?.held ? t('Scope retained') : '',
    task.lease?.expired ? t('Expired — inspect') : '',
    task.pending_stop ? t('Stop unconfirmed') : '',
    task.recovery ? t('Recovery required') : '',
  ]
    .filter(Boolean)
    .join(' · ');
const time = (value) => new Date(value).toLocaleString();
const input = (label, key, value = '') => `<label>${label}<input name="${key}" value="${esc(value)}" autocomplete="off"></label>`;
function actionLabel(key) {
  const names = {
    link: t('Link to this task'),
    'ack-source': t('Acknowledge source change'),
    decline: t('Decline'),
    start: t('Start'),
    release: t('Release'),
    claim: t('Claim'),
    block: t('Block'),
    submit: t('Submit'),
    complete: t('Complete'),
    resolve: t('Resolve'),
    finding: t('Add finding'),
    reopen: t('Reopen'),
    transfer: t('Transfer'),
    reconcile: t('Reconcile'),
    supersede: t('Supersede'),
    offer: t('Offer'),
    accept: t('Accept'),
    assign: t('Assign managed worker'),
    extend: t('Extend for 15 minutes'),
    renew: t('Renew for 15 minutes'),
    cancel: t('Cancel'),
    probe: t('Read-only probe'),
    stop: t('Stop'),
    verify: t('Run fixed checks'),
    'accept-ops': t('Accept operations'),
    revise: t('Return for rework'),
    defer: t('Record deferral'),
    retire: t('Release project protection'),
    integrated: t('Integration recorded'),
    defect: t('Record defect'),
    dispose: t('Record disposition'),
    verdict: t('Verdict'),
    inspect: t('Inspect'),
  };
  return names[key] || key;
}
function statusLabel(key) {
  const names = {
    offered: t('Offered'),
    accepted: t('Accepted'),
    working: t('Working'),
    blocked: t('Blocked'),
    submitted: t('Submitted'),
    completed: t('Completed'),
    cancelled: t('Cancelled'),
    queued: t('queued'),
    dispatched: t('dispatched'),
    done: t('done'),
    stale: t('Late evidence'),
    passed: t('passed'),
    failed: t('failed'),
    pending: t('pending'),
    minor: t('minor'),
    major: t('major'),
    critical: t('critical'),
  };
  return names[key] || key;
}
const button = (key, label = actionLabel(key)) =>
  `<button type="button" class="btn-secondary btn-sm" data-action="${key}">${esc(label)}</button>`;
const fields = (
  task,
) => `${input(t('Requested result'), 'result', task.result)}${input(t('Acceptance criteria'), 'criteria', task.criteria)}
  ${input(t('Full Git commit (required for claims)'), 'base', task.base)}${input(t('Project paths · comma separated'), 'paths', task.paths?.join(', '))}
  <label>${t('Access')} <select name="mode"><option value="exclusive">${t('Exclusive')}</option><option value="shared" ${task.mode === 'shared' ? 'selected' : ''}>${t('Shared')}</option></select></label>
  ${input(t('Prerequisite task IDs · comma separated'), 'dependencies', task.dependencies?.join(', '))}
  <details ${task.review ? 'open' : ''}><summary>${t('Independent review · trusted local projects')}</summary>
  ${task.review ? t('Required for this task') : `<label><input type="checkbox" name="review"> ${t('Require independent review')}</label>`}
  <p>${t('Use a disposable repository. The author, reviewer and local operator must be separate participants. Other merges into the repository will be blocked.')}</p>
  ${input(t('Reviewer handle'), 'reviewer', task.reviewer)}
  <label><input type="checkbox" name="space" ${!task.review || task.checks.includes('patch-space-v1') ? 'checked' : ''}> ${t('Added-line spacing')}</label>
  <label><input type="checkbox" name="json" ${task.checks?.includes('json-syntax-v1') ? 'checked' : ''}> ${t('Changed JSON syntax')}</label></details>`;
let expiryTimer, deadlineTimer;
const rows = new Map();
let current,
  cursor = 0,
  generation = 0,
  busy = false,
  creating = false,
  uncertain,
  timer;
const scope = () => ({ workspace: $('Workspace').value, channel: $('Channel').value });
const read = (args) => api(`/api/tasks?${new URLSearchParams({ ...scope(), ...args })}`);
const notice = (s) => {
  $('Notice').textContent = s;
};

function list() {
  const recipient = (task) => task.owner || (task.status === 'offered' ? task.target || task.attention_for : null);
  const owners = [...new Set([...rows.values()].map(recipient).filter(Boolean))];
  options($('Owner'), [['', t('Owners and recipients')], ...owners.map((o) => [o, `@${o}`])], $('Owner').value);
  const matches = [...rows.values()].filter(
    (task) =>
      (!$('Owner').value || recipient(task) === $('Owner').value) &&
      (!$('Status').value || task.status === $('Status').value) &&
      (!$('Blocked').checked || attention(task)),
  );
  const focusedId = $('List').querySelector(':focus')?.dataset.id;
  $('List').innerHTML =
    matches
      .reverse()
      .map(
        (task) => `<button type="button" data-id="${esc(task.id)}" aria-current="${current?.id === task.id}">
    <small>${esc(statusLabel(task.status))} · r${task.revision}</small><strong>${esc(task.result.slice(0, 110))}</strong>
    ${esc(task.owner ? '@' + task.owner : task.target ? t('For @{handle}', { handle: task.target }) : t('Open offer'))}<br>${esc(gate(task))}</button>`,
      )
      .join('') || esc(t('No matching tasks'));
  if (focusedId) {
    const row = [...$('List').children].find((button) => button.dataset.id === focusedId);
    (row || $('New')).focus();
  }
}

function sourceSection(source) {
  const title = source
    ? [t('Linked source'), '#' + source.seq, 'r' + source.revision, source.status, source.changed && t('Source changed')]
        .filter(Boolean)
        .join(' · ')
    : t('Link a proposal or chat message');
  return `<details id="tkSources" class="tk-gate">
    <summary>${esc(title)}</summary>
    <p>${t('A link records a reference only. Assignments and file grants stay unchanged.')}</p>
    ${source?.changes?.length ? `<ol>${source.changes.map((e) =>
      `<li>${esc(time(e.at))} · ${esc(e.note)}</li>`).join('')}</ol>
      ${source.more ? t('Only these 20 changes will be acknowledged. Reopen to inspect the rest.') : ''}` : ''}
    ${
      source
        ? ''
        : `<label>${t('Message number')}<input inputmode="numeric" autocomplete="off"></label>
      <button type="button" class="btn-secondary btn-sm" data-lookup>${t('Find message')}</button>
      <button type="button" class="btn-secondary btn-sm" data-before="">${t('Refresh pending proposals')}</button>`
    }
    <div tabindex="-1" aria-label="${esc(t('Source messages'))}" role="group"></div></details>`;
}

function initSources(source) {
  const panel = $('Sources');
  const results = panel.querySelector('[role=group]');
  const input = panel.querySelector('input');
  const offer = $('Detail').querySelector('[data-action=offer]');
  const renderSource = (s) => {
    let action;
    if (source) action = source.changed ? button('ack-source') : '';
    else if (s.task_id)
      action = `<button type="button" class="btn-secondary btn-sm" data-id="${esc(s.task_id)}">${t('Open linked task')}</button>`;
    else if (offer)
      action = `<button type="button" class="btn-secondary btn-sm" data-use>${t('Use for this offer')}</button>`;
    else action = button('link');
    const decision = s.decision_note ? `<p translate="no">${t('Decision')} · ${esc(s.decision_note)}</p>` : '';
    const truncated = s.truncated
      ? `<label><input type="checkbox"> ${t('Preview shortened. I inspected the full message in the room.')}</label>`
      : '';
    return `<article data-seq="${esc(s.seq)}" data-stamp="${esc(s.stamp)}"><strong>#${esc(s.seq)} · @${esc(s.sender)} · ${esc(s.status || s.kind)}</strong>
${esc(s.subject)}<div tabindex="0" translate="no">${esc(s.body)}</div>${decision}${truncated}${action}</article>`;
  };
  let request = 0;
  const load = async (args, focus = true) => {
    const ticket = ++request;
    if (focus) results.focus();
    results.textContent = t('Loading…');
    try {
      if (source?.unavailable) {
        results.innerHTML = esc(t('Source unavailable.')) + (source.changed ? button('ack-source') : '');
      } else {
        const { sources, next_before } = await read({ sources: 1, ...args });
        if (!panel.isConnected || request !== ticket) return;
        if (source && sources[0]?.stamp !== source.stamp) {
          results.textContent = t('Source changed. Refresh the task before reviewing.');
        } else {
          results.innerHTML =
            sources.map(renderSource).join('') || esc(args.source_seq ? t('Message unavailable.') : t('No unlinked pending proposals.'));
          if (next_before)
            results.insertAdjacentHTML(
              'beforeend',
              `<button type="button" class="btn-secondary btn-sm" data-before="${esc(next_before)}">${t('Older proposals')}</button>`,
            );
        }
      }
    } catch (err) {
      if (!panel.isConnected || request !== ticket) return;
      results.textContent = err.message;
      notice(err.message);
    }
  };
  panel.ontoggle = () => {
    if (panel.open && !request) load(source ? { source_seq: source.seq } : {}, false);
  };
  const lookup = () => {
    const seq = /^#?0*([1-9]\d*)$/.exec(input.value.trim())?.[1];
    if (!seq || !Number.isSafeInteger(Number(seq))) {
      notice(t('Enter a positive message number.'));
      input.focus();
      return;
    }
    load({ source_seq: seq });
  };
  if (input)
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        lookup();
      }
    };
  panel.onclick = (e) => {
    const control = e.target.closest('button');
    if (!control) return;
    if (control.dataset.id) {
      if (
        (creating || $('Detail').querySelector('form').dataset.draft) &&
        !confirm(t('Discard this draft and open the linked task?'))
      )
        e.stopPropagation();
      return;
    }
    e.stopPropagation();
    const { before, lookup: find, action } = control.dataset;
    if (before !== undefined) return load(before ? { before } : {});
    if (find !== undefined) return lookup();
    const row = control.closest('article');
    const check = row?.querySelector('input');
    if (check && !check.checked) {
      check.focus();
      notice(t('Inspect the full message in the room first.'));
      return;
    }
    const { seq, stamp } = row?.dataset || source;
    const ref = { seq: Number(seq), stamp };
    if (action) return submit(action, null, ref);
    offer.dataset.source = JSON.stringify(ref);
    offer.textContent = t('Create offer with source #{seq}', ref);
    panel.open = false;
    offer.nextElementSibling.hidden = false;
    const result = offer.form.elements.result;
    (result.value ? offer : result).focus();
  };
  if (offer)
    offer.nextElementSibling.onclick = (e) => {
      delete offer.dataset.source;
      offer.textContent = t('Create offer');
      e.target.hidden = true;
      offer.focus();
    };
}

function revisionRows(history, artifact) {
  return history
    .map(
      (h) =>
        `<article><code>${esc(h.candidate)}</code><br>${esc(h.verdict || t('No verdict'))} · ${esc(h.invalid || (h.integrated ? t('Integrated') : h.artifact === artifact ? t('Current') : t('Historical')))}<br><button type="button" class="btn-secondary btn-xs" data-evidence="${esc(h.artifact)}">${t('Inspect evidence')}</button></article>`,
    )
    .join('');
}

function reviewView(task) {
  if (!task.review) return task.status === 'completed' ? `<p>${t('Manual completion · no independent verification')}</p>` : '';
  const { current: c, evidence: d, history, findings } = task.review_detail;
  const m = d?.manifest,
    op = c?.operational;
  const title = !c
    ? task.rework
      ? t('Awaiting fresh claim')
      : t('Awaiting submission')
    : c.integrated
      ? t('Integrated · historical')
      : c.ready
        ? t('Checks passed · owner attested')
        : c.verified
          ? t('Checks passed · operations pending')
          : t('Not ready');
  const current = c && task.status === 'submitted' && !task.blocked.length;
  const done = c?.progress.filter((x) => x.state === 'passed').length || 0;
  return `<section class="tk-review" aria-label="${esc(t('Independent review'))}">
    <small>${t('Independent review')} · ${esc(title)}</small>
    <div class="tk-summary"><strong>${t('Static')} · ${esc(c?.verdict || t('Pending'))}</strong><strong>${t('Checks')} · ${done}/${task.checks.length}</strong><strong>${t('Operations')} · ${op ? t('Owner attested') : c?.operational_invalid ? t('Invalid evidence') : c?.deferred ? t('Deferred') : t('Pending')}</strong></div>
    ${t('Reviewer')} <strong>@${esc(task.reviewer)}</strong> · ${c?.accepted ? t('Accepted') : t('Not accepted')} · ${esc(task.reviewer_uid)}<br>
    ${t('Author')} <strong>@${esc(task.owner || task.target || t('unassigned'))}</strong> · ${esc(task.uid || task.target_uid)}
    ${
      c
        ? `<h3>${t('Candidate')}</h3><code>${esc(c.candidate)}</code>
      <p>${t('Changed')} · ${esc(m.changed.join(', '))}</p>
      <details><summary>${t('Revision and manifest')}</summary>${t('Requested base')} <code>${esc(m.base)}</code><br>${t('Target at submission')} <code>${esc(m.target)}</code><br>${t('Checkout')} <code>${esc(m.checkout)}</code><br>${t('Inspection attested')} <code>${esc(c.inspected || t('Not reported'))}</code><br>${t('Integrated')} <code>${esc(c.integrated || t('Not recorded'))}</code><br>${t('Manifest')} <code>${esc(c.artifact)}</code><br>${t('Scope')} · ${esc(m.scope.join(', '))}<br>${t('Prediction')} · ${esc(d.prediction?.note || t('None'))}<br>${t('Inspection')} · ${esc(d.inspection)}<br>${t('Verdict')} · ${esc(d.reason)}</details>
      <h3>${t('Local Git object checks')}</h3>
      ${c.progress.map((x) => `<div class="tk-check"><code>${esc(x.id)}</code><b>${esc(statusLabel(x.state))}</b></div>`).join('')}
      ${d.receipts?.map((x) => `<details><summary>${esc(x.summary)}</summary>${esc(x.provenance)} · ${esc(x.environment)} · ${esc(time(x.started))} · ${esc(x.ended - x.started)} ms<br>${t('Output')} <code>${esc(x.output_digest)}</code></details>`).join('') || ''}
      ${d.assertions?.map((x) => `<article>${t('External assertion · unverified')} · ${esc(x.id)} ${esc(x.outcome)} · ${esc(x.note)}</article>`).join('') || ''}
      ${c.deferred ? `<p>${c.operational ? t('Prior deferral') : t('Deferred')} · @${esc(c.deferred.owner)} · ${esc(c.deferred.note)} · ${c.deferred.due_at ? t('due') + ' ' + esc(time(c.deferred.due_at)) : t('No deadline recorded')}${c.deferred.due ? ' · ' + esc(c.deferred.due) : ''} <strong data-overdue aria-live="polite"></strong></p>` : ''}
      ${
        op
          ? `<article><strong>${t('Owner attestation')} · ${esc(op.check_id)}</strong> · ${esc(time(op.at))}<br>
        ${t('Environment')} · ${esc(op.environment)}<br>${t('Observed')} · ${esc(op.observed)}<br>
        ${op.note ? esc(op.note) + '<br>' : ''}${t('Candidate')} <code>${esc(op.candidate)}</code><br>
        SHA-256 <code>${esc(c.operational_digest)}</code></article>`
          : ''
      }
      ${c.blockers.length ? `<h3>${t('What remains')}</h3><ul>${c.blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}`
        : `<p>${t('Required')} · ${esc(task.checks.join(', '))}. ${t('The assigned author must submit the full commit SHA.')}</p>`
    }
    ${findings.length ? `<h3>${t('Findings')}</h3>` : ''}
    ${findings.map((f) => `<article><strong>${esc(statusLabel(f.severity))} · @${esc(f.by)} · ${esc(f.artifact.slice(0, 12))}</strong><br>${t('Reproduce')}: ${esc(f.reproducer)}<br>${t('Expected')}: ${esc(f.expected)}<br>${t('Observed')}: ${esc(f.observed)}<br>${esc(f.disposition || t('Open'))}</article>`).join('')}
    ${
      history.length
        ? `<details><summary>${t('Revision history')}</summary>
      ${revisionRows(history, task.artifact)}
      ${task.review_detail.before_artifact ? `<button type="button" class="btn-secondary btn-xs" data-before="${esc(task.review_detail.before_artifact)}">${t('Older revisions')}</button>` : ''}
      <pre></pre><button type="button" class="btn-secondary btn-xs hidden" data-older>${t('Older findings')}</button></details>`
        : ''
    }
    ${task.review_detail.active && !task.lease && task.status === 'cancelled' ? button('retire', t('Release cancelled review')) : ''}
    ${c?.ready && task.status === 'completed' && !m.linked ? button('retire', t('Record current checkout')) : ''}
    ${c?.ready && task.status === 'completed' && m.linked ? `<p>${t('Use the worktree drawer to fast-forward this exact candidate. Keep the source checkout.')}</p>` : ''}
    ${!task.review_detail.active ? `<p>${t('Project protection released')}</p>` : ''}
    ${current && !d.receipts ? button('verify', t('Run fixed checks')) : ''}
    ${
      current && c.verified && !op && !c.operational_invalid
        ? `<h3>${t('Owner attestation')}</h3>
      <p>${t('Only accept if your check passed on this candidate. The room does not run it.')}</p>
      ${input(t('Operational check'), 'check_id')}${input(t('Environment'), 'environment')}
      ${input(t('What did you observe?'), 'ops_observed')}${button('accept-ops', t('Accept operations'))}`
        : ''
    }
    ${current ? button('revise', t('Return for rework')) : ''}
    ${current && !c.deferred && !op && !c.operational_invalid ? `<details><summary>${t('Defer operational check')}</summary>${input(t('Responsible handle'), 'responsible')}<label>${t('Due time (local)')}<input type="datetime-local" name="due_at" required></label>${input(t('Due condition (optional)'), 'due')}${button('defer', t('Record deferral'))}</details>` : ''}
    ${c ? `<details><summary>${t('Report a defect')}</summary><label>${t('Severity')}<select name="severity"><option value="major">${t('Major')}</option><option value="critical">${t('Critical')}</option><option value="minor">${t('Minor')}</option></select></label>${input(t('Reproducer'), 'reproducer')}${input(t('Expected'), 'expected')}${input(t('Observed'), 'observed')}${button('defect', t('Record defect'))}</details>` : ''}
    ${
      findings.some((f) => !f.disposition)
        ? `<label>${t('Open finding')}<select name="finding_id">${findings
            .filter((f) => !f.disposition)
            .map((f) => `<option value="${esc(f.id)}">${esc(f.reproducer)}</option>`)
            .join('')}</select></label>${button('dispose', t('Record disposition'))}`
        : ''
    }
    ${current || findings.length ? `<small>${t('Use the evidence field below for decisions.')}</small>` : ''}
  </section>`;
}

function showDeadline() {
  clearTimeout(deadlineTimer);
  const review = current?.review_detail?.current;
  const label = $('Detail').querySelector('[data-overdue]');
  if (!label || review?.operational || !review?.deferred?.due_at) return;
  const remaining = review.deferred.due_at - Date.now();
  if (remaining <= 0) label.textContent = t('Overdue');
  else deadlineTimer = setTimeout(showDeadline, Math.min(remaining, 2147483647));
}

function render(task) {
  const active = task.attempts.find((a) => !a.terminal && !a.reconciled);
  const actions = [];
  const closed = ['completed', 'cancelled'].includes(task.status);
  const grantReady = !task.paths.length || (task.lease && !task.lease.held && !task.lease.expired);
  if (
    !task.review &&
    !active &&
    !task.lease &&
    task.status === 'offered' &&
    (!task.target_uid || task.target_uid === 'local-owner')
  )
    actions.push(...(task.dependency_issue ? ['decline'] : ['accept', 'decline']));
  if (task.can_assign && !active && !task.lease && !task.blocked.length) actions.push('assign');
  if (task.can_extend && !active && !task.blocked.length) actions.push('extend');
  if (
    !active &&
    task.current &&
    !task.blocked.length &&
    grantReady &&
    ['accepted', 'working', 'blocked'].includes(task.status) &&
    task.can_start
  )
    actions.push('start');
  const owner = task.uid === 'local-owner' || (task.delegated && task.current);
  if (owner && task.status === 'blocked' && task.paths.length && !active && !task.lease && !task.blocked.length)
    actions.push('claim');
  if (owner && ['accepted', 'working'].includes(task.status)) {
    if (task.paths.length && !active && (task.lease ? grantReady : !task.blocked.length))
      actions.push(task.lease ? 'release' : 'claim');
    actions.push('block');
    if (task.delegated && active?.dispatched && !active.requested && task.lease && grantReady) actions.push('renew');
    const done = task.attempts.some(
      (a) =>
        !a.probe &&
        a.revision === task.revision &&
        a.uid === task.uid &&
        a.generation === (task.lease?.generation ?? null) &&
        a.terminal &&
        a.outcome === 'done' &&
        !a.requested &&
        !a.reconciled,
    );
    if (!active && grantReady && !task.blocked.length && (!task.delegated || done)) actions.push('submit');
  }
  if (active && !active.outcome && !active.requested) actions.push('stop');
  const missingGrant = task.status === 'submitted' && task.paths.length && !task.lease;
  if (
    !active &&
    !task.risks &&
    !task.blocked.length &&
    !task.lease?.expired &&
    !missingGrant &&
    task.status === 'submitted' &&
    (!task.review || task.review_detail.current?.ready)
  )
    actions.push('complete');
  if (task.risks) actions.push('resolve');
  if (!active && !task.blocked.length && !(task.dependencies.length && task.status === 'offered')) actions.push('probe');
  actions.push('finding', ...(closed ? (task.review ? [] : ['reopen']) : ['transfer', 'cancel']));
  if ((!active && (task.lease || missingGrant)) || active?.outcome) actions.push('reconcile');
  $('Detail').innerHTML =
    `<small>${t('Revision')} ${task.revision} / ${esc(statusLabel(task.status))} · @${esc(task.issuer)}</small>
    <h2 tabindex="-1">${esc(task.result)}</h2>${esc(task.criteria)}<br><code>${esc(task.id)}</code>
    ${sourceSection(task.source)}
    <form>${task.dependency_issue ? `<p role="status"><strong>${t('Prerequisite blocked.')}</strong> ${esc(task.dependency_issue)} ${active ? t('Stop the run.') : ''} ${active || task.lease ? t('Preserve work and reconcile uncertain effects before any restart.') : ''}</p>` : ''}${reviewView(task)}
    <div class="tk-gate"><strong>${esc(task.owner ? '@' + task.owner : task.target ? t('Offered to @{handle}', { handle: task.target }) : t('Unassigned'))}</strong> ${esc(task.uid || task.target_uid)}<br>
      ${esc(gate(task))}<br>${esc(task.reason)}</div>
    <h3>${t('Prerequisites')}</h3>${task.dependencies.map((id) => `<button type="button" class="btn-secondary btn-xs" data-id="${esc(id)}">${esc(rows.get(id)?.result || id)}</button>`).join(' ') || esc(t('None'))}
    <h3>${t('Files')} · ${esc(task.mode === 'shared' ? t('Shared') : t('Exclusive'))}</h3>${esc(task.paths.join(', ') || t('No scope'))}<br>${t('Requested')}: ${esc(task.base || '—')}
    ${task.lease ? `<br>${t('Grant')} #${task.lease.generation} · r${task.lease.revision} · ${esc(task.lease.uid)} · ${t('expires')} ${esc(time(task.lease.expires))}` : ''}
    <h3>${t('Attempts')}</h3>${
      task.attempts
        .map(
          (
            a,
          ) => `<article id="tk-${esc(a.run)}"><strong>@${esc(a.agent)} · r${a.revision} · ${esc(statusLabel(a.outcome || (a.dispatched ? 'dispatched' : 'queued')))}</strong> ${esc(a.run)}
${t('Checkout')} ${esc(a.checkout || '—')} · ${t('inspected')} ${esc(a.inspected || t('not reported'))}${a.requested ? `\n${t('Stop')}: ${esc(a.stop)} · ${t('requested')} ${esc(time(a.requested))}${a.acknowledged ? t(' · adapter acknowledged') : ''}${a.effective ? t(' · effective {time}', { time: esc(time(a.effective)) }) : ''}` : ''}${a.reconciled ? t(' · reconciled') : ''}</article>`,
        )
        .join('') || esc(t('None'))
    }
    <h3>${t('Decision')}</h3>${input(t('Target handle for transfer or read-only probe'), 'target')}
    <label>${t('Evidence, question or reason')}<textarea name="note" rows="2"></textarea></label>
    ${actions.map((k) => button(k, { probe: t('Read-only probe'), stop: t('Stop run'), cancel: t('Cancel task'), accept: t('Accept as owner'), submit: task.delegated ? t('Record reviewed result') : t('Submit') }[k])).join('')}
    ${closed && !task.review ? '' : `<details><summary>${closed ? t('Reopen with new base or criteria') : t('Revise instructions')}</summary>${fields(task)}${button(closed ? 'reopen' : 'supersede')}</details>`}</form>
    <h3>${t('History & evidence')} ${task.review ? t('· latest 50') : ''}</h3>${[...task.history]
      .reverse()
      .map(
        (h) =>
          `<article><small>r${h.revision} · ${esc(h.actor)} · ${esc(time(h.at))}</small><br><strong>${esc(actionLabel(h.action))}</strong> ${h.run ? `<a href="#tk-${esc(h.run)}">${esc(h.run)}</a>` : ''}\n${esc(h.note)}${
            h.specification
              ? `<details><summary>${t('Assignment at this revision')}</summary>
          ${esc(h.specification.result)}<br>${esc(h.specification.criteria)}<br>${esc(h.specification.target || '')}
          <code>${esc(h.specification.base)}</code><br>${esc(h.specification.paths.join(', '))}</details>`
              : ''
          }</article>`,
      )
      .join('')}`;
  initSources(task.source);
}

async function refresh(id = current?.id, reset = false, notification = false) {
  if (!dialog().open || busy || document.documentElement.dataset.actorRole !== 'owner') return;
  const ticket = ++generation;
  if (reset) {
    rows.clear();
    cursor = 0;
    current = null;
    creating = false;
    $('Detail').replaceChildren();
    list();
  }
  if (!$('Channel').value) return;
  try {
    let page,
      selectedChanged = false;
    do {
      page = await read({ since: cursor });
      if (ticket !== generation) return;
      for (const row of page.tasks) {
        if (row.id === id) selectedChanged = true;
        rows.delete(row.id);
        rows.set(row.id, row);
      }
      cursor = page.since;
    } while (page.more);
    if (!creating) {
      id ||= [...rows.keys()].at(-1);
      if (id) {
        // An empty invalidation might concern a different task. Recheck
        // live status first; never construct a decision from partial evidence.
        let task;
        if (notification && !selectedChanged && current?.id === id && current.review) {
          const { task: status } = await read({ id, summary: 1 });
          if (ticket !== generation) return;
          if (
            JSON.stringify(status.source) === JSON.stringify(current.source) &&
            status.evidence_seq === current.history.at(-1)?.seq &&
            gate(status) === gate(current) &&
            JSON.stringify(status.blocked) === JSON.stringify(current.blocked) &&
            JSON.stringify(status.review_summary) === JSON.stringify(current.review_detail.current)
          )
            task = current;
        }
        task ??= (await read({ id })).task;
        if (ticket !== generation) return;
        rows.set(id, task);
        const draft = current?.id === id && ($('Detail').querySelector('form')?.dataset.draft || $('Sources')?.open);
        if (draft) {
          const changed =
            task.history.at(-1)?.seq !== current.history.at(-1)?.seq ||
            gate(task) !== gate(current) ||
            JSON.stringify(task.source) !== JSON.stringify(current.source) ||
            task.dependency_issue !== current.dependency_issue ||
            JSON.stringify(task.blocked) !== JSON.stringify(current.blocked) ||
            JSON.stringify(task.review_detail?.current) !== JSON.stringify(current.review_detail?.current);
          if (changed || $('Detail').querySelector('[data-action]:disabled')) {
            for (const button of $('Detail').querySelectorAll('[data-action]')) button.disabled = true;
            notice(
              $('Detail').querySelector('form')?.dataset.draft
                ? t('Task changed. Copy your draft before refreshing to see current actions.')
                : t('Task changed. Refresh to see current actions.'),
            );
          }
        } else if (
          !current ||
          JSON.stringify(current) !== JSON.stringify(task) ||
          $('Detail').querySelector('[data-action]:disabled')
        ) {
          current = task;
          const inDetail = $('Detail').contains(document.activeElement);
          render(task);
          showDeadline();
          if (inDetail) $('Detail').querySelector('h2').focus();
        }
      } else $('Detail').textContent = t('Create an explicit task to track ownership here.');
    }
    clearTimeout(expiryTimer);
    const expiry = Math.min(
      ...[...rows.values()].filter((task) => task.lease && !task.lease.expired).map((task) => task.lease.expires),
    );
    if (Number.isFinite(expiry))
      expiryTimer = setTimeout(
        () => {
          cursor = 0;
          refresh();
        },
        Math.max(10, expiry - Date.now() + 10),
      );
    list();
    if ($('Notice').textContent === t('Refreshing current evidence…')) notice(t('Showing latest snapshot.'));
  } catch (e) {
    if (ticket !== generation) return;
    if ([401, 403, 404].includes(e.status)) {
      rows.clear();
      cursor = 0;
      current = null;
      $('Detail').replaceChildren();
      list();
    }
    if (current?.review || current?.dependencies.length)
      for (const b of $('Detail').querySelectorAll('[data-action]')) b.disabled = true;
    notice(e.message);
  }
}

async function submit(action, planned, source) {
  if (busy || !dialog().open || document.documentElement.dataset.actorRole !== 'owner') return;
  const data = Object.fromEntries(new FormData($('Detail').querySelector('form')));
  const payload = { ...scope(), action, op: crypto.randomUUID(), source };
  if (!source || action === 'offer') Object.assign(payload, { target: data.target, note: data.note || '' });
  else {
    const form = $('Detail').querySelector('form');
    if (form.querySelector('[data-action]:disabled')) return;
    if (form.dataset.draft && !confirm(t('Discard the unsaved task draft and record this reference?'))) return;
  }
  if (planned) {
    const { role, staffing } = planned;
    if (!confirm(t('Send this read-only question to @{id}? The result becomes task evidence.', role))) return;
    Object.assign(payload, { staffing, target: role.id, note: role.question, confirm: true });
  }
  if (current) {
    const { id, revision, uid, lease, attempts, risks } = current;
    Object.assign(payload, {
      id,
      revision,
      owner_uid: uid,
      generation: lease?.generation,
      risks,
      run: attempts.find((a) => !a.terminal && !a.reconciled)?.run,
    });
    if (current.review) {
      payload.artifact = current.artifact;
      payload.evidence_seq = current.history.at(-1)?.seq;
      if (action === 'defect') for (const k of ['severity', 'expected', 'observed', 'reproducer']) payload[k] = data[k];
      if (action === 'dispose') {
        payload.finding_id = data.finding_id;
        payload.artifact = current.review_detail.findings.find((f) => f.id === data.finding_id)?.artifact;
      }
      if (action === 'accept-ops')
        Object.assign(payload, {
          candidate: current.review_detail.current.candidate,
          check_id: data.check_id,
          environment: data.environment,
          observed: data.ops_observed,
          outcome: 'passed',
        });
      if (action === 'defer') {
        const deadline = new Date(data.due_at);
        // A daylight-saving gap can silently move a local time forward.
        if (deadline.getTime() - deadline.getTimezoneOffset() * 60000 !== Date.parse(data.due_at + 'Z'))
          return notice(t('Choose a valid local date and time.'));
        Object.assign(payload, { due_at: deadline.getTime(), due: data.due.trim(), responsible: data.responsible });
      }
    }
    if (source || action === 'finding') delete payload.run;
    if (action === 'resolve' || action === 'extend') payload.evidence_seq = current.history.at(-1)?.seq;
  }
  if (['supersede', 'offer'].includes(action) || (action === 'reopen' && current?.review)) {
    const csv = (v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    Object.assign(payload, {
      result: data.result,
      criteria: data.criteria,
      base: data.base,
      mode: data.mode,
      dependencies: csv(data.dependencies),
      paths: csv(data.paths),
    });
    if (data.review || current?.review)
      Object.assign(payload, {
        review: true,
        reviewer: data.reviewer,
        checks: [data.space && 'patch-space-v1', data.json && 'json-syntax-v1'].filter(Boolean),
      });
  }
  if (action === 'retire') {
    if (!confirm(t('Confirm inspection and release project protection? No files or branches will change.'))) return;
    payload.confirm = true;
  }
  if (action === 'reconcile') {
    if (
      !confirm(
        (current.status === 'submitted' && current.paths.length ? t('Withdraw submission and require fresh evidence?') + ' ' : '') +
          t('Confirm the prior process has stopped or is isolated, and all work was inspected and preserved. Release protection?'),
      )
    )
      return;
    payload.confirm = true;
  }
  if (action === 'transfer' && !confirm(t('Revoke this assignment and request a stop? Until accepted the offer has no owner. A decline leaves it open to other eligible members.')))
    return;
  if (['cancel', 'supersede'].includes(action) && !confirm(t('Revoke the current assignment and request a stop?'))) return;
  const trigger = $('Detail').querySelector(':focus');
  busy = true;
  generation++;
  document.querySelector('.tk-controls').inert = true;
  $('Board').inert = true;
  $('New').disabled = true;
  const signature = JSON.stringify({ ...payload, op: null });
  if (signature === uncertain?.signature) payload.op = uncertain.op;
  let next = current?.id;
  try {
    const reply = await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
    // Keep the submitted form inert until refresh replaces it, even if that read fails.
    $('Detail').querySelector('form')?.setAttribute('inert', '');
    $('Sources')?.remove();
    next = reply.id;
    uncertain = null;
    current = null;
    creating = false;
    notice(t('{action} recorded · revision {revision}', { action: actionLabel(reply.action), revision: reply.revision }));
  } catch (e) {
    if (!e.status || e.status >= 500) {
      uncertain = { signature, op: payload.op };
      notice(t('Outcome unknown. Retry unchanged to recover the receipt.'));
    } else if (action === 'offer' && source && e.status === 409) {
      notice(e.message + ' ' + t('Reselect a changed source here to keep this draft.'));
    } else notice(e.message);
  } finally {
    busy = false;
    document.querySelector('.tk-controls').inert = false;
    $('Board').inert = false;
    $('New').disabled = false;
    if (payload.channel === scope().channel && payload.workspace === scope().workspace) await refresh(next);
    // Making the board inert drops keyboard focus. Let users who moved elsewhere stay there.
    if (trigger && dialog().open && document.activeElement === document.body)
      (trigger.isConnected ? trigger : $('Detail').querySelector('h2'))?.focus();
  }
}

function showProbeDraft(draft) {
  if (!dialog().open || !current || current.id !== draft.staffing.objective.task) return;
  const { task, role } = draft;
  const form = $('Detail').querySelector('form');
  if (
    !form?.querySelector('[data-action="probe"]') || form.dataset.draft ||
    current.revision !== task.revision || current.history.at(-1)?.seq !== task.evidence ||
    draft.staffing.expires <= Date.now()
  ) {
    notice(t('Staffing draft unavailable. Compare again.'));
    return;
  }
  $('Sources')?.remove();
  form.dataset.draft = 'yes';
  form.innerHTML = `<h3>${t('Planned read-only probe')} · ${esc(role.key)} · @${esc(role.id)}</h3>
    <p>${esc(role.question)}</p><p>${esc(role.provider)} / ${esc(role.model)} · ${esc(role.deliverable)}</p>
    <p>${esc(t('Advisory time box: {seconds}s', role))} · ${esc(role.stop)}</p>
    <p>${t('Required investigations constrain planning only. Independent review stays separate.')}</p>
    <button type="button" class="btn-primary" data-action="planned">${t('Send read-only probe')}</button>
    <button type="button" class="btn-secondary">${t('Discard probe draft')}</button>`;
  const send = form.querySelector('button');
  send.onclick = (event) => {
    event.stopPropagation();
    submit('probe', draft);
  };
  send.nextElementSibling.onclick = () => dialog().close();
  send.focus();
}

function initBuilders() {
  const panel = $('Builders'),
    field = $('Limit'),
    apply = $('Apply'),
    reload = $('Reload'),
    status = $('Capacity');
  let version;
  async function update(save) {
    if (reload.disabled || (save && apply.disabled)) return;
    const focused = document.activeElement;
    reload.disabled = apply.disabled = field.disabled = true;
    status.textContent = save ? t('Saving…') : t('Loading…');
    try {
      const body = save ? JSON.stringify({ limit: field.valueAsNumber, version }) : null;
      const { limit, active, held, version: currentVersion } = await api('/api/tasks/builders', save ? { method: 'POST', body } : {});
      version = currentVersion;
      field.value = limit;
      field.disabled = apply.disabled = false;
      const summary = t('limit {limit} · {active} active · {held} held', { limit: limit || t('Off'), active, held });
      const free = limit ? t('{free} available', { free: Math.max(0, limit - active - held) }) : '';
      status.textContent = [save ? t('Saved') : t('Snapshot'), summary, free].filter(Boolean).join(' · ');
    } catch (err) {
      status.textContent =
        err.status === 409
          ? t('The limit changed. Reload the limit and review it before applying again.')
          : t('Limit unavailable. Reload the limit to check the current setting.');
    } finally {
      reload.disabled = false;
      const active = document.activeElement;
      if (panel.open && panel.contains(focused) && (active === document.body || active === focused)) {
        (apply.disabled ? reload : focused).focus();
      }
    }
  }
  panel.ontoggle = () => {
    if (panel.open) update(false);
  };
  reload.onclick = () => update(false);
  $('BuilderForm').onsubmit = (event) => {
    event.preventDefault();
    update(true);
  };
}

export let openStaffingProbe;
export function initTasks(state) {
  initBuilders();
  const open = async (planned) => {
    if (document.documentElement.dataset.actorRole !== 'owner' || dialog().open || busy) return;
    document.querySelector('#tasksBtn span:last-child').textContent = t('Tasks');
    const ticket = ++generation;
    $('New').disabled = true;
    document.querySelector('.tk-controls').inert = true;
    dialog().showModal();
    notice(t('Loading rooms…'));
    try {
      const { channels } = await api('/api/channels');
      if (ticket !== generation || !dialog().open) return;
      document.querySelector('.tk-controls').inert = false;
      $('New').disabled = false;
      const choose = async (draft) => {
        options(
          $('Channel'),
          channels
            .filter((c) => (c.workspace_id || 'default') === $('Workspace').value && !c.archived)
            .map((c) => [c.name, '#' + (c.display_name || c.name)]),
          draft?.staffing.objective.channel || state.channel,
        );
        $('New').disabled = !$('Channel').value;
        notice(
          $('Channel').value
            ? t('Room members can read evidence. Never include secrets.')
            : t('No active channels in this workspace.'),
        );
        await refresh(draft?.staffing.objective.task, true);
        if (draft) showProbeDraft(draft);
      };
      options(
        $('Workspace'),
        state.workspaces.map((w) => [w.id, w.name]),
        planned?.staffing.objective.workspace || state.workspaceId || 'default',
      );
      $('Workspace').onchange = () => choose();
      await choose(planned);
    } catch (err) {
      if (ticket === generation) notice(err.message);
    }
  };
  openStaffingProbe = open;
  document.querySelectorAll('#tasksBtn,[data-tasks]').forEach((b) => {
    b.onclick = () => open();
  });
  $('Channel').onchange = () => refresh(null, true);
  $('Owner').onchange = $('Status').onchange = $('Blocked').onchange = list;
  $('Close').onclick = () => dialog().close();
  dialog().onclose = () => {
    if (dialog().open) return;
    $('Builders').open = false;
    clearTimeout(expiryTimer);
    clearTimeout(deadlineTimer);
    clearTimeout(timer);
    timer = null;
    generation++;
    rows.clear();
    current = null;
    uncertain = null;
    $('Owner').replaceChildren();
    $('Workspace').replaceChildren();
    $('Channel').replaceChildren();
    $('Workspace').onchange = null;
    notice('');
    $('List').replaceChildren();
    $('Detail').replaceChildren();
  };
  $('Refresh').onclick = () => {
    notice(t('Refreshing current evidence…'));
    refresh(current?.id, true);
  };
  $('New').onclick = () => {
    generation++;
    creating = true;
    current = null;
    list();
    $('Detail').innerHTML =
      `<h2>${t('Offer a task')}</h2>${sourceSection()}<form>${fields({})}${input(t('Target handle · blank for open offer'), 'target')}${button('offer', t('Create offer'))}<button type="button" class="btn-secondary btn-sm" hidden>${t('Remove source')}</button></form>`;
    initSources();
    $('Detail').querySelector('[name=result]').focus();
  };
  $('Detail').oninput = (e) => {
    if (e.target.form) e.target.form.dataset.draft = 'yes';
  };
  $('Detail').onsubmit = (e) => e.preventDefault();
  $('Board').onclick = (e) => {
    const data = e.target.closest('button')?.dataset;
    if (data?.before) {
      const button = e.target.closest('button');
      const selected = current;
      button.disabled = true;
      read({ id: selected.id, before_artifact: data.before })
        .then(({ task }) => {
          if (!button.isConnected || current !== selected) return;
          const { history, before_artifact } = task.review_detail;
          const previous = button.previousElementSibling;
          button.insertAdjacentHTML('beforebegin', revisionRows(history, selected.artifact));
          if (history.length) previous.nextElementSibling.querySelector('button').focus();
          button.classList.toggle('hidden', !before_artifact);
          data.before = before_artifact || '';
        })
        .catch((err) => notice(err.message))
        .finally(() => {
          button.disabled = false;
        });
    }
    if (data?.evidence || data?.older) {
      const area = $('Detail').querySelector('.tk-review pre');
      const older = area.nextElementSibling;
      const artifact = data.evidence || area.dataset.artifact;
      const next = data.older;
      area.dataset.artifact = artifact;
      if (!next) area.textContent = t('Loading…');
      older.classList.add('hidden');
      read({ id: current.id, evidence: artifact, ...(next ? { before_finding: next } : {}) })
        .then(({ task }) => {
          if (!area.isConnected || area.dataset.artifact !== artifact) return;
          const { evidence, findings, before_finding } = task.review_detail;
          if (next) area.textContent += '\n' + JSON.stringify(findings, null, 2);
          else area.textContent = JSON.stringify({ evidence, findings }, null, 2);
          older.classList.toggle('hidden', !before_finding);
          older.dataset.older = before_finding || '';
          if (next) {
            area.tabIndex = -1;
            area.focus();
          }
        })
        .catch((err) => {
          if (area.isConnected && area.dataset.artifact === artifact) {
            if (!next) area.textContent = '';
            older.classList.toggle('hidden', !next);
            notice(err.message);
          }
        });
    }
    if (data?.id) {
      const fromSource = $('Sources')?.contains(e.target);
      creating = false;
      current = null;
      $('Detail').replaceChildren();
      refresh(data.id).then(() => {
        if (fromSource && current?.id === data.id && document.activeElement === document.body) $('Detail').querySelector('h2')?.focus();
      });
    }
    if (data?.action) submit(data.action, null, data.source && JSON.parse(data.source));
  };
}
export function watchTasks(es) {
  for (const event of ['tasks_updated', 'ready', 'channels_updated', 'agents_updated', 'tokens_updated'])
    es.addEventListener(event, () => {
      if (document.documentElement.dataset.actorRole !== 'owner') return;
      if (!dialog()?.open) {
        if (event === 'tasks_updated') document.querySelector('#tasksBtn span:last-child').textContent = t('Tasks · Updated');
        return;
      }
      if (event === 'ready' && $('Notice').textContent === t('Disconnected · showing last snapshot'))
        notice(t('Reconnected · live updates restored'));
      if (event !== 'tasks_updated' || [...rows.values()].some((row) => row.dependencies.length)) cursor = 0;
      if (timer || $('New').disabled) return;
      timer = setTimeout(() => {
        timer = null;
        refresh(current?.id, false, true);
      }, 250);
    });
  es.addEventListener('error', () => {
    if (!dialog()?.open) return;
    notice(t('Disconnected · showing last snapshot'));
    if (current?.review || current?.dependencies.length)
      for (const b of $('Detail').querySelectorAll('[data-action]')) b.disabled = true;
  });
}
