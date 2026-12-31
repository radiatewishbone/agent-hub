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
    task.can_write ? t('Write grant active') : t('No write grant'),
    task.risks ? tn(task.risks, '{n} open finding', '{n} open findings') : '',
    task.blocked.length ? t('Waiting for {count}', { count: task.blocked.length }) : '',
    task.owner && !task.current ? t('Instance unavailable') : '',
    task.lease?.held ? t('Scope retained') : task.lease?.expired ? t('Expired — inspect') : '',
    task.pending_stop ? t('Stop unconfirmed') : '',
    task.recovery ? t('Recovery required') : '',
  ]
    .filter(Boolean)
    .join(' · ');
const time = (value) => new Date(value).toLocaleString();
const input = (label, key, value = '') => `<label>${label}<input name="${key}" value="${esc(value)}" autocomplete="off"></label>`;
function actionLabel(key) {
  const names = {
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
  ${input(t('Prerequisite task IDs · comma separated'), 'dependencies', task.dependencies?.join(', '))}`;
let expiryTimer;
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
  const owners = [...new Set([...rows.values()].map((task) => task.owner).filter(Boolean))];
  options($('Owner'), [['', t('All owners')], ...owners.map((o) => [o, `@${o}`])], $('Owner').value);
  const matches = [...rows.values()].filter(
    (task) =>
      (!$('Owner').value || task.owner === $('Owner').value) &&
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

function render(task) {
  const active = task.attempts.find((a) => !a.terminal && !a.reconciled);
  const actions = [];
  const closed = ['completed', 'cancelled'].includes(task.status);
  const grantReady = !task.paths.length || (task.lease && !task.lease.held && !task.lease.expired);
  if (!active && !task.lease && task.status === 'offered' && (!task.target_uid || task.target_uid === 'local-owner'))
    actions.push('accept', 'decline');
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
    if (task.paths.length && !active && (!task.lease || grantReady)) actions.push(task.lease ? 'release' : 'claim');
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
  if (!active && !task.risks && !task.blocked.length && !task.lease?.expired && !missingGrant && task.status === 'submitted')
    actions.push('complete');
  if (task.risks) actions.push('resolve');
  if (!active) actions.push('probe');
  actions.push('finding', ...(closed ? ['reopen'] : ['transfer', 'cancel']));
  if ((!active && (task.lease || missingGrant)) || active?.outcome) actions.push('reconcile');
  $('Detail').innerHTML =
    `<small>${t('Revision')} ${task.revision} / ${esc(statusLabel(task.status))} · @${esc(task.issuer)}</small>
    <h2 tabindex="-1">${esc(task.result)}</h2>${esc(task.criteria)}<br><code>${esc(task.id)}</code>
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
    <h3>${t('Decision')}</h3><form>${input(t('Target handle for transfer or read-only probe'), 'target')}
    <label>${t('Evidence, question or reason')}<textarea name="note" rows="2"></textarea></label>
    ${actions.map((k) => button(k, { probe: t('Read-only probe'), stop: t('Stop run'), cancel: t('Cancel task'), accept: t('Accept as owner'), submit: task.delegated ? t('Record reviewed result') : t('Submit') }[k])).join('')}
    ${closed ? '' : `<details><summary>${t('Revise instructions')}</summary>${fields(task)}${button('supersede')}</details>`}</form>
    <h3>${t('History & evidence')}</h3>${[...task.history]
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
}

async function refresh(id = current?.id, reset = false) {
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
    let page;
    do {
      page = await read({ since: cursor });
      if (ticket !== generation) return;
      for (const row of page.tasks) {
        rows.delete(row.id);
        rows.set(row.id, row);
      }
      cursor = page.since;
    } while (page.more);
    if (!creating) {
      id ||= [...rows.keys()].at(-1);
      if (id) {
        const { task } = await read({ id });
        if (ticket !== generation) return;
        const draft = current?.id === id && $('Detail').querySelector('form')?.dataset.draft;
        if (draft) {
          const changed = task.history.at(-1)?.seq !== current.history.at(-1)?.seq || gate(task) !== gate(current);
          if (changed) {
            for (const button of $('Detail').querySelectorAll('[data-action]')) button.disabled = true;
            notice(t('Task changed. Copy your draft before refreshing to see current actions.'));
          }
        } else if (!current || JSON.stringify(current) !== JSON.stringify(task)) {
          current = task;
          const inDetail = $('Detail').contains(document.activeElement);
          render(task);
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
  } catch (e) {
    if (ticket !== generation) return;
    if ([401, 403, 404].includes(e.status)) {
      rows.clear();
      cursor = 0;
      current = null;
      $('Detail').replaceChildren();
      list();
    }
    notice(e.message);
  }
}

async function submit(action) {
  if (busy || !dialog().open || document.documentElement.dataset.actorRole !== 'owner') return;
  const data = Object.fromEntries(new FormData($('Detail').querySelector('form')));
  const payload = { ...scope(), action, op: crypto.randomUUID(), target: data.target, note: data.note || '' };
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
    if (action === 'finding') delete payload.run;
    if (action === 'resolve' || action === 'extend') payload.evidence_seq = current.history.at(-1)?.seq;
  }
  if (['supersede', 'offer'].includes(action)) {
    const csv = (v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    Object.assign(payload, data, { dependencies: csv(data.dependencies), paths: csv(data.paths) });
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
  if (['cancel', 'supersede', 'transfer'].includes(action) && !confirm(t('Revoke the current assignment and request a stop?')))
    return;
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
    next = reply.id;
    uncertain = null;
    current = null;
    creating = false;
    notice(t('{action} recorded · revision {revision}', { action: actionLabel(reply.action), revision: reply.revision }));
  } catch (e) {
    if (!e.status || e.status >= 500) {
      uncertain = { signature, op: payload.op };
      notice(t('Outcome unknown. Retry unchanged to recover the receipt.'));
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

export function initTasks(state) {
  const open = async () => {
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
      const choose = () => {
        options(
          $('Channel'),
          channels
            .filter((c) => (c.workspace_id || 'default') === $('Workspace').value && !c.archived)
            .map((c) => [c.name, '#' + (c.display_name || c.name)]),
          state.channel,
        );
        $('New').disabled = !$('Channel').value;
        notice(
          $('Channel').value
            ? t('Room members can read evidence. Never include secrets.')
            : t('No active channels in this workspace.'),
        );
        refresh(null, true);
      };
      options(
        $('Workspace'),
        state.workspaces.map((w) => [w.id, w.name]),
        state.workspaceId || 'default',
      );
      $('Workspace').onchange = choose;
      choose();
    } catch (err) {
      if (ticket === generation) notice(err.message);
    }
  };
  document.querySelectorAll('#tasksBtn,[data-tasks]').forEach((b) => {
    b.onclick = open;
  });
  $('Channel').onchange = () => refresh(null, true);
  $('Owner').onchange = $('Status').onchange = $('Blocked').onchange = list;
  $('Close').onclick = () => dialog().close();
  dialog().onclose = () => {
    clearTimeout(expiryTimer);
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
  $('Refresh').onclick = () => refresh(current?.id, true);
  $('New').onclick = () => {
    generation++;
    creating = true;
    current = null;
    list();
    $('Detail').innerHTML =
      `<h2>${t('Offer a task')}</h2><form>${fields({})}${input(t('Target handle · blank for open offer'), 'target')}${button('offer', t('Create offer'))}</form>`;
    $('Detail').querySelector('input').focus();
  };
  $('Detail').oninput = (e) => {
    if (e.target.form) e.target.form.dataset.draft = 'yes';
  };
  $('Detail').onsubmit = (e) => e.preventDefault();
  $('Board').onclick = (e) => {
    const data = e.target.closest('button')?.dataset;
    if (data?.id) {
      creating = false;
      current = null;
      $('Detail').replaceChildren();
      refresh(data.id);
    }
    if (data?.action) submit(data.action);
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
        refresh();
      }, 250);
    });
  es.addEventListener('error', () => {
    if (dialog()?.open) notice(t('Disconnected · showing last snapshot'));
  });
}
