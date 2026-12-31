// Session-local staffing notes for existing agents. Never part of template
// serialization or launch. Only an applied role can open a separate Tasks draft.
import { openStaffingProbe } from './tasks.js';
import { t } from './i18n.js';
import { api } from './api.js';
import { escHtml as esc } from './escape.js';

const investigations = ['boundary', 'encoding', 'migration', 'retry'];
const drafts = new Map();
const keyOf = (room) => JSON.stringify(room);
const usd = (n) => (n == null ? t('price unknown') : `$${n.toFixed(6)}`);
const list = (s) =>
  s
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((v) => v.replace(/^@/, ''));
const button = (action, label) =>
  `<button type="button" class="btn-secondary btn-sm" data-plan-action="${action}">${label}</button>`;
const field = (label, control) => `<label class="wf-field"><span>${esc(label)}</span>${control}</label>`;
function state(room) {
  const key = keyOf(room);
  if (!drafts.has(key)) drafts.set(key, { input: { mode: 'balanced', independent: true, edit: true }, note: '', serial: 0 });
  return drafts.get(key);
}
function objective(room, d) {
  const o = {
    ...room,
    task: d.task?.trim() || undefined,
    criteria: d.criteria,
    checks: d.checks,
    edit: d.edit,
    independent: d.independent,
    mode: d.mode,
    pool: list(d.pool || ''),
    providers: list(d.providers || ''),
    risks: {},
    locks: {},
  };
  for (const k of ['budget', 'size', 'deadline']) if (d[k]) o[k] = Number(d[k]);
  for (const k of investigations) if (d[k]) o.risks[k] = d[k];
  for (const k of ['lead', 'review', ...investigations]) {
    const id = d[`lock-${k}`]?.trim().replace(/^@/, '');
    if (id) o.locks[k] = id;
  }
  return o;
}
function label(key) {
  const values = {
    lead: t('lead'),
    review: t('review'),
    encoding: t('encoding'),
    boundary: t('boundary'),
    migration: t('migration'),
    retry: t('retry'),
    economy: t('economy'),
    balanced: t('balanced'),
    quality: t('quality'),
    high: t('high'),
    low: t('low'),
    required: t('required'),
  };
  return key ? values[key] || key : t('off');
}
function stageOrder(r) {
  return r.key === 'review' ? Infinity : r.wave || 0;
}
function stage(r) {
  return r.wave ? t('Probe wave {wave} · ', r) + label(r.key) : label(r.key);
}
function report(s) {
  const p = s.plan;
  if (!p) return '';
  const c = p.capacity;
  const alternative = (r) =>
    t('{size} seats · {cost} · {seconds}s · {waves} probe waves · {tokens} repeated input tokens · {roles}', {
      size: r.size,
      cost: usd(r.usd),
      seconds: r.seconds,
      waves: r.waves,
      tokens: r.duplicated,
      roles: r.roles.map((a) => `${label(a.key)} @${a.id} (${a.provider}/${a.model || t('default')})`).join(', '),
    });
  const selected = p.alternatives[p.picks[s.input.mode]];
  const capacity = t(
    '{configured} configured · {busy} busy · {queued} queued · {eligible} eligible · {slots} free planning slots (memory cap {cap}).',
    { ...c, eligible: p.eligible, cap: c.cap ?? t('unknown') },
  );
  const task =
    p.task &&
    t('Task v{revision} · evidence {evidence} · depends on {dependencies} · required checks {checks}', {
      ...p.task,
      dependencies: p.task.dependencies.join(', ') || t('none'),
      checks: p.task.checks.join(', ') || t('as specified'),
    });
  return `<p>${esc(capacity)}</p>
   ${task ? `<p>${esc(task)}</p>` : ''}
   ${Number.isFinite(c.limits?.codex) ? `<p>${esc(t('Codex capacity for this team · {count}', { count: c.limits.codex }))}</p>` : ''}
   <details><summary>${t('Workers and exclusions')}</summary>${p.inventory.map((a) => `<p>${esc(t('@{id} · {provider}/{model} · {approval} · {samples} priced runs · {reason}', { ...a, model: a.model || t('default'), reason: a.reason || t('available') }))}</p>`).join('')}</details>
   ${p.blockers.length ? `<p class="wf-role-missing">${t('No feasible team.')} ${esc(p.blockers.join(' · '))}</p>` : ''}
   ${p.notices?.length ? `<section class="wf-advice" role="note"><ul>${p.notices.map((n) => `<li><span><strong>${esc(n.title)}.</strong> ${esc(n.detail)}</span></li>`).join('')}</ul></section>` : ''}
   ${
     selected
       ? `<h4>${esc(t('Suggested · {cost} · {seconds}s', { cost: usd(selected.usd), seconds: selected.seconds }))}</h4>
   <p>${esc(t('{handoffs} handoffs · lead first, {waves} investigation waves, then review if required. {duplicated} repeated input tokens.', selected))}</p>
   ${p.roles
     .map(
       (
         r,
       ) => `<article><strong>${esc(`${stage(r)} · @${r.id} · ${r.provider}/${r.model || t('default')} · ${r.approval}`)}</strong>
     <p>${esc(r.question)} ${esc(t('Supply {context}. Return {deliverable}.', r))}</p>
     <p>${esc(t('Needs {prerequisite} → {handoff}. {stop}', r))}</p>
     <p>${esc(t('{seconds}s · {calls} calls · {fresh} in / {output} out · {cost}', { ...r, cost: usd(r.usd) }))} · ${esc(r.required ? t('required or locked') : t('marginal {cost} / {seconds}s', { cost: usd(r.deltaUsd), seconds: r.deltaSeconds ?? t('unknown') }))}</p>
     ${p.applied && r.wave ? button('probe-' + r.key, t('Review {risk} probe in Tasks', { risk: label(r.key) })) : ''}</article>`,
     )
     .join('')}
   <details><summary>${t('Compare modes and model assignments')}</summary>${Object.entries(p.picks)
     .map(([k, i]) => `<p><b>${esc(label(k))}</b> ${esc(alternative(p.alternatives[i]))}</p>`)
     .join('')}
   <ol>${p.alternatives.map((r) => `<li>${esc(alternative(r))}</li>`).join('')}</ol></details>`
       : ''
   }
   ${p.omitted.map((r) => `<p class="wf-role-missing">${esc(t('Uncovered {role} · {reason}', { role: label(r.key), reason: r.reason }))}</p>`).join('')}
   <p>${esc(p.assumptions)}</p>
   ${selected ? button('draft', t('Apply to staffing draft')) : ''} ${button('decline', t('Decline'))}`;
}
function notes(s) {
  return s.note || s.previous != null
    ? field(
        t('Staffing draft · editable notes for this tab'),
        `<textarea class="field-input" data-plan-note rows="8">${esc(s.note)}</textarea>`,
      ) + (s.previous != null ? button('revert', t('Revert staffing draft')) : '')
    : '';
}
export function staffingHtml(room, open) {
  if (document.documentElement.dataset.actorRole !== 'owner') return '';
  const s = state(room),
    d = s.input;
  const input = (name, title, type = 'text', hint = '') =>
    field(
      title,
      `<input class="field-input compact" type="${type}" data-plan-input="${name}" maxlength="320" placeholder="${esc(hint)}" value="${esc(d[name] || '')}">`,
    );
  const select = (name, title, options) =>
    field(
      title,
      `<select class="field-input compact" data-plan-input="${name}">${options.map((k) => `<option value="${k}" ${d[name] === k ? 'selected' : ''}>${esc(label(k))}</option>`).join('')}</select>`,
    );
  const check = (name, title) =>
    `<label><input type="checkbox" data-plan-input="${name}" ${d[name] ? 'checked' : ''}> ${title}</label>`;
  return `<details class="wf-planner advanced-drawer" data-plan-room="${esc(keyOf(room))}" data-wf-fold="staffing" ${open ? 'open' : ''}><summary>${esc(t('Plan staffing · existing agents in #{room}', { room: room.channel }))}</summary>
    <div class="wf-role-body"><p>${t('Compare agents already in this room. Notes stay in this tab. Applying a draft changes only your notes.')}</p>
    ${input('criteria', t('Acceptance criteria'))}${input('checks', t('Required checks'))}
    <div class="wf-role-grid">${input('task', t('Existing task ID (optional)'))}${select('mode', t('Mode'), ['economy', 'balanced', 'quality'])}
    ${input('budget', t('USD ceiling'), 'number', t('No ceiling'))}${input('deadline', t('Deadline (seconds)'), 'number')}${input('size', t('Exact seats (1–6)'), 'number', t('Smallest fit'))}
    ${input('providers', t('Provider IDs'), 'text', t('All, comma-separated'))}${input('pool', t('Shortlist handles'), 'text', t('All, comma-separated'))}</div>
    ${check('independent', t('Independent review'))}${check('edit', t('Changes needed (ask approval)'))}
    <p>${t('Economy covers required work. Balanced adds high priorities. Quality tries every requested check. Turn off an investigation to exclude it, then compare again.')}</p>
    <div class="wf-role-grid">${investigations.map((k) => select(k, t('Investigate {risk}', { risk: label(k) }), ['', 'required', 'high', 'low'])).join('')}</div>
    <details><summary>${t('Lock roles to existing handles')}</summary><div class="wf-role-grid">${['lead', 'review', ...investigations].map((k) => input(`lock-${k}`, t('Lock {role}', { role: label(k) }))).join('')}</div></details>
    ${button('preview', t('Compare teams'))}<div role="status" data-plan-status>${esc(s.status || '')}</div>
    <div data-plan-report>${report(s)}</div><div data-plan-notes>${notes(s)}</div></div></details>`;
}
function invalidate(s, message) {
  s.serial++;
  s.loading = false;
  s.status = message;
  s.plan = null;
}
function update(root, s, edit = false) {
  root.querySelector('[data-plan-status]').textContent = s.status;
  root.querySelector('[data-plan-report]').innerHTML = report(s);
  if (edit) root.querySelector('[data-plan-notes]').innerHTML = notes(s);
}
export function invalidateStaffing(clear = false) {
  for (const s of drafts.values())
    if (s.plan || s.loading) invalidate(s, t('Connection changed. Compare again before applying.'));
  const root = document.querySelector('.wf-planner');
  if (clear === true) {
    drafts.clear();
    root?.remove();
    return;
  }
  if (root) {
    root.querySelector('[data-plan-report]').textContent = '';
    root.querySelector('[data-plan-status]').textContent = t('Connection changed. Compare again before applying.');
  }
}
export function bindStaffing(pane, current) {
  window.addEventListener('offline', () => invalidateStaffing());
  pane?.addEventListener('input', (e) => {
    const el = e.target,
      root = el.closest('.wf-planner');
    if (!root || root.dataset.planRoom !== keyOf(current())) return;
    const s = state(current());
    if (el.hasAttribute('data-plan-note')) {
      s.note = el.value;
      if (s.loading) {
        invalidate(s, t('Draft changed. Compare again.'));
        update(root, s);
      }
      return;
    }
    if (!el.dataset.planInput) return;
    s.input[el.dataset.planInput] = el.type === 'checkbox' ? el.checked : el.value;
    invalidate(s, s.plan || s.status ? t('Inputs changed. Compare again.') : '');
    update(root, s);
  });
  pane?.addEventListener('click', async (e) => {
    const action = e.target.dataset.planAction;
    if (!action || document.documentElement.dataset.actorRole !== 'owner') return;
    const root = e.target.closest('.wf-planner'),
      room = current(),
      s = state(room);
    if (root.dataset.planRoom !== keyOf(room)) {
      invalidateStaffing();
      return;
    }
    if (action === 'draft' && !s.plan) return;
    if (action.startsWith('probe-')) {
      const role = s.plan?.roles.find((r) => r.wave && action === 'probe-' + r.key);
      if (!role || !s.plan.applied) return;
      const { expected, expires, applied, task } = s.plan;
      openStaffingProbe({
        role, task, staffing: { objective: objective(room, s.input), expected, expires, applied, risk: role.key },
      });
      return;
    }
    if (action === 'revert') {
      s.plan = null;
      [s.note, s.previous] = [s.previous, s.note];
      s.serial++;
      s.loading = false;
      s.status = t('Draft restored.');
      update(root, s, true);
      return;
    }
    if (action === 'decline') {
      invalidate(s, t('Declined. Draft unchanged.'));
      update(root, s);
      return;
    }
    const serial = ++s.serial;
    const request = { objective: objective(room, s.input), action, expected: s.plan?.expected, expires: s.plan?.expires };
    s.status = t('Checking availability…');
    s.loading = true;
    s.plan = null;
    update(root, s);
    try {
      const plan = await api('/api/runner/workflows/plan', { method: 'POST', cache: 'no-store', body: JSON.stringify(request) });
      if (s.serial !== serial) return;
      if (keyOf(current()) !== keyOf(room) || !root.isConnected || !root.closest('dialog')?.open) {
        invalidate(s, t('Room changed. Compare again.'));
        return;
      }
      s.plan = plan;
      s.status = t('Snapshot only · expires in two minutes.');
      if (action === 'draft') {
        s.previous = s.note;
        const x = request.objective;
        const selected = plan.alternatives[plan.picks[x.mode]];
        const required = investigations.filter((key) => x.risks[key] === 'required');
        const locks = Object.entries(x.locks).map(([key, id]) => `${label(key)} @${id}`);
        s.note = [
          `#${room.channel} ${x.task || ''} · ${x.criteria}`,
          t('{mode} · {size} seats · estimated {cost} / {seconds}s · {waves} probe waves', {
            ...selected, mode: label(x.mode), cost: usd(selected.usd),
          }),
          ...(x.budget == null ? [] : [t('USD ceiling: {budget}', x)]),
          ...(x.deadline == null ? [] : [t('Deadline: {deadline}s', x)]),
          ...(x.providers.length ? [t('Providers: {list}', { list: x.providers.join(', ') })] : []),
          ...(x.pool.length ? [t('Shortlist: {list}', { list: x.pool.join(', ') })] : []),
          x.edit ? t('Changes require approval.') : t('Read-only work.'),
          ...(plan.task ? [t('Task v{revision} · evidence {evidence}', plan.task)] : []),
          t('Checks: {checks}', { checks: [x.checks, ...(plan.task?.checks || [])].join(', ') }),
          ...(locks.length ? [t('Owner locks: {list}', { list: locks.join(', ') })] : []),
          ...(required.length ? [t('Required investigations: {list}', { list: required.map(label).join(', ') })] : []),
          ...(selected.waves ? [t('Owner: check investigation evidence and resolve findings before review or final checks.')] : []),
          ...(plan.task && selected.waves ? [t('Confirm each probe separately. Compare again for each additional question.')] : []),
          ...plan.roles.toSorted((a, b) => stageOrder(a) - stageOrder(b)).map((r) =>
            t(
              '{role} @{id} ({provider}/{model}, {approval}): {question} Use {context}. Needs {prerequisite}. Return {deliverable} to {handoff}. {seconds}s / {cost}. {stop}',
              { ...r, role: stage(r), model: r.model || t('default'), cost: usd(r.usd) },
            ),
          ),
          ...plan.omitted.map((r) => t('Uncovered: {role} ({reason})', { role: label(r.key), reason: r.reason })),
        ].join('\n');
        s.status = t('Staffing draft updated. No tasks or agents started.');
      }
    } catch (err) {
      if (s.serial !== serial) return;
      invalidate(s, err.message || t('Unable to compare. Reconnect and try again.'));
    } finally {
      if (s.serial === serial) s.loading = false;
    }
    update(root, s, action === 'draft');
    if (action === 'draft' && s.plan) root.querySelector('[data-plan-note]').focus();
  });
}
