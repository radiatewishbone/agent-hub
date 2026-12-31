// Pure, bounded staffing comparison. No provider discovery, allocation or task writes.

const probes = {
  boundary: ['Does the inclusive boundary hold?', 'zero, adjacent and invalid examples', 'range contract'],
  encoding: ['Do multibyte values round-trip?', 'byte-level round-trip example', 'format contract'],
  migration: ['Can old records still be read?', 'old/new compatibility matrix', 'schema versions'],
  retry: ['Does duplicate delivery change the result?', 'duplicate and interruption trace', 'idempotence contract'],
};
const modes = ['economy', 'balanced', 'quality'];
const object = (x) => x && typeof x === 'object' && !Array.isArray(x);
const valid = (condition, message) => {
  if (!condition) throw new Error(message);
};
const handle = (x) => typeof x === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(x);
const text = (x) => typeof x === 'string' && x.trim() && x.length <= 320;
const money = (n) => Math.ceil(n * 1e6) / 1e6;

export function validateObjective(x) {
  valid(
    object(x) && text(x.criteria) && text(x.checks),
    'Enter acceptance criteria and required checks (up to 320 characters each)',
  );
  valid(typeof x.independent === 'boolean' && typeof x.edit === 'boolean', 'Choose review and change requirements');
  valid(modes.includes(x.mode), 'Choose Economy, Balanced or Quality');
  valid(x.size == null || (Number.isInteger(x.size) && x.size >= 1 && x.size <= 6), 'Choose one to six seats');
  valid(x.budget == null || (Number.isFinite(x.budget) && x.budget >= 0), 'Invalid USD limit');
  valid(x.deadline == null || (Number.isSafeInteger(x.deadline) && x.deadline > 0), 'Invalid deadline in seconds');
  valid(
    object(x.risks) &&
      Object.entries(x.risks).every(([k, v]) => Object.hasOwn(probes, k) && ['required', 'high', 'low'].includes(v)),
    'Choose a known investigation and priority',
  );
  valid(
    object(x.locks) &&
      Object.entries(x.locks).every(([k, v]) => ['lead', 'review', ...Object.keys(x.risks)].includes(k) && handle(v)),
    'Lock only requested roles to valid handles',
  );
  for (const list of [x.providers, x.pool])
    valid(Array.isArray(list) && list.length <= 16 && list.every(handle), 'Invalid provider or agent list');
  valid((x.task == null || handle(x.task)) && text(x.workspace) && text(x.channel), 'Choose a room and valid task ID');
}

// Cold discovery, common evidence, role input and a lead coordination allowance.
// Reserve one rework + final verification pass. No assumed cache discount.
function estimate(key, count, review, bytes) {
  const lead = key === 'lead';
  const repeat = lead || (review && key === 'review');
  const coordination = lead ? (count - 1) * 250 : 0;
  const common = 1200 + bytes;
  const fresh = 1000 + common + (lead ? 1200 : 600) + coordination + (repeat ? common + 600 : 0);
  return {
    fresh,
    output: (lead ? 600 : 300) + (repeat ? 300 : 0),
    calls: 1 + Number(repeat),
    coordination,
    seconds: (lead ? 45 : 30) + (repeat ? 15 : 0),
  };
}

function price(agent, load) {
  if (!agent.rates) return null;
  return money((load.fresh * agent.rates.input + load.output * agent.rates.output) / 1e6);
}

function describe(key, input, review) {
  const [question, deliverable, context] =
    key === 'lead'
      ? [
          'What meets the acceptance criteria?',
          input.edit ? 'candidate and required check results' : 'analysis with check results',
          'objective, prerequisites and allowed scope',
        ]
      : key === 'review'
        ? [
            'What falsifies acceptance independently?',
            'independent verdict with a counterexample or receipts',
            'exact candidate, criteria and checks',
          ]
        : probes[key];
  return {
    question,
    deliverable,
    context,
    prerequisite:
      key === 'lead'
        ? 'cleared dependencies and explicit acceptance'
        : key === 'review'
          ? 'frozen candidate after investigations; predict first'
          : 'lead candidate',
    handoff: key === 'lead' ? 'owner for separate checks' : key === 'review' || !review ? 'owner' : 'owner before final review',
    stop: 'Return evidence or blocker at the time box. No peer dispatch or retries.',
  };
}

function compare(a, b) {
  return (
    Number(a.usd == null) - Number(b.usd == null) ||
    a.usd - b.usd ||
    a.seconds - b.seconds ||
    a.names.localeCompare(b.names, 'en')
  );
}

export function planTeam(input, snapshot) {
  validateObjective(input);
  const { agents, lanes = {}, capacity, blockers = [] } = snapshot;
  const locks = { ...input.locks };
  const reasons = new Set(blockers);
  const { task } = snapshot;
  for (const [key, id] of [
    ['lead', task?.owner || task?.target],
    ['review', task?.reviewer],
  ])
    if (id) {
      if (locks[key] && locks[key] !== id) reasons.add(`Task fixes ${key} at @${id}`);
      locks[key] = id;
    }
  if (task && Boolean(task.paths.length && task.mode === 'exclusive') !== input.edit)
    reasons.add('Match the change requirement to the task write scope');
  const review = Boolean(input.independent || task?.review || locks.review);
  const base = review ? ['lead', 'review'] : ['lead'];
  const risks = Object.keys(probes).filter((k) => input.risks[k]);
  const mandatory = [...base, ...risks.filter((k) => input.risks[k] === 'required' || locks[k])];
  const optional = risks.filter((k) => !mandatory.includes(k));
  const bytes = Buffer.byteLength(input.criteria + input.checks);
  const available = agents
    .filter(
      (a) =>
        !a.reason &&
        (!input.pool.length || input.pool.includes(a.id)) &&
        (!input.providers.length || input.providers.includes(a.provider)),
    )
    .sort((a, b) => a.id.localeCompare(b.id, 'en'));
  if (available.length > 8) reasons.add('Shortlist up to eight eligible agents');
  if (!capacity.slots) reasons.add('No free runner slot');
  if (input.size < mandatory.length && input.size != null)
    reasons.add(`Need ${mandatory.length} seats for mandatory checks and locks`);
  if (input.size > mandatory.length + optional.length) reasons.add('Not enough distinct questions for that team size');
  if (new Set(Object.values(locks)).size !== Object.keys(locks).length) reasons.add('Locks must use independent instances');
  const candidates = {},
    unavailable = {};
  for (const key of [...mandatory, ...optional]) {
    candidates[key] = available.filter(
      (a) =>
        (!locks[key] || locks[key] === a.id) &&
        (key === 'lead' && input.edit ? a.write : a.read) &&
        (!task ||
          (base.includes(key)
            ? (key === 'review' || ['codex', 'openai-compat'].includes(a.provider)) && (!task.review || a.credentials.length)
            : a.provider === 'openai-compat')),
    );
    if (task && !base.includes(key)) {
      if (task.status === 'offered' && task.dependencies.length)
        unavailable[key] = 'Accept the task with its prerequisites in Tasks, then compare again';
      else if (candidates[key].length && candidates[key].every((a) => !a.rates && (input.budget != null || a.remaining != null)))
        unavailable[key] = input.budget != null
          ? 'Task probes use OpenAI-compatible workers with unknown prices under the USD ceiling'
          : 'Task probes have unknown prices under the eligible agents’ spending limits';
      if (unavailable[key]) candidates[key] = [];
    }
    if (mandatory.includes(key) && !candidates[key].length) {
      const hint =
        task && !base.includes(key)
          ? 'task probes need a read-only text OpenAI-compatible worker'
          : task?.review ? 'check task credentials, room access and approval mode' : 'check access, provider, approval and capability';
      reasons.add(unavailable[key] || `No eligible ${key}${locks[key] ? ' @' + locks[key] : ''} · ${hint}`);
    }
  }
  const alternatives = [],
    failed = new Set(Object.values(unavailable));
  // Each subset has at most 8P6 assignments. Lead and review are serial;
  // independent read-only investigations can occupy the same wave.
  if (!reasons.size)
    for (let mask = 0; mask < 2 ** optional.length; mask++) {
      const keys = [...mandatory, ...optional.filter((_, i) => mask & (1 << i))];
      if (input.size && keys.length !== input.size) continue;
      const loads = keys.map((k) => estimate(k, keys.length, review, bytes));
      const chosen = [];
      const best = [];
      function visit(i, usd) {
        if (i < keys.length) {
          for (const a of candidates[keys[i]]) {
            if (chosen.some((b) => b.uid === a.uid)) continue;
            const cost = price(a, loads[i]);
            if (cost == null && (input.budget != null || a.remaining != null)) {
              failed.add('Price unknown under spending limit');
              continue;
            }
            if (a.remaining != null && cost > a.remaining) {
              failed.add(`@${a.id} has insufficient budget`);
              continue;
            }
            const sum = usd == null || cost == null ? null : Math.round((usd + cost) * 1e6) / 1e6;
            if (input.budget != null && sum > input.budget) {
              failed.add('Exceeds workflow budget');
              continue;
            }
            chosen.push(a);
            visit(i + 1, sum);
            chosen.pop();
          }
          return;
        }
        const parallel = chosen.slice(base.length);
        const counts = new Map();
        for (const a of parallel) {
          const lane = lanes[a.id];
          if (lane) counts.set(lane, (counts.get(lane) || 0) + 1);
        }
        const waves = Math.max(Math.ceil(parallel.length / capacity.slots), ...counts.values());
        const handoffs = keys.length - 1;
        const seconds = loads[0].seconds + (review ? loads[1].seconds : 0) + 30 * waves + 5 * handoffs;
        if (input.deadline != null && seconds > input.deadline) {
          failed.add('Exceeds critical-path deadline');
          return;
        }
        const row = { usd, seconds, waves, handoffs, names: chosen.map((a) => a.id).join(','), size: keys.length };
        if (best.length === 2 && compare(row, best[1]) >= 0) return;
        row.roles = chosen.map((a, j) => ({
          key: keys[j],
          id: a.id,
          provider: a.provider,
          model: a.model,
          approval: a.approval,
          required: mandatory.includes(keys[j]),
          ...loads[j],
          usd: price(a, loads[j]),
        }));
        row.omitted = risks.filter((k) => !keys.includes(k));
        row.duplicated = (keys.length - 1) * (1200 + bytes);
        best.push(row);
        best.sort(compare);
        best.length = Math.min(best.length, 2);
      }
      visit(0, 0);
      alternatives.push(...best);
    }
  if (!alternatives.length && !reasons.size) {
    for (const reason of failed) reasons.add(reason);
    if (!reasons.size) reasons.add('Too few distinct eligible instances for the selected checks');
  }
  const picks = {};
  for (const mode of modes) {
    const loss = (row) => row.omitted.reduce((n, k) => n + (input.risks[k] === 'high' ? 5 : mode === 'quality' ? 1 : 0), 0);
    const rank = (a, b) => (mode === 'economy' ? 0 : loss(a) - loss(b)) || a.size - b.size || compare(a, b);
    picks[mode] = alternatives.length ? alternatives.indexOf([...alternatives].sort(rank)[0]) : null;
  }
  const pick = alternatives[picks[input.mode]];
  const roles =
    pick?.roles.map((role) => {
      const smaller = alternatives
        .filter(
          (row) =>
            row.size === pick.size - 1 && row.roles.every((r) => pick.roles.some((p) => p.key === r.key && p.key !== role.key)),
        )
        .sort(compare)[0];
      return {
        ...role,
        ...describe(role.key, input, review),
        deltaUsd: smaller?.usd != null && pick.usd != null ? +(pick.usd - smaller.usd).toFixed(6) : null,
        deltaSeconds: smaller ? pick.seconds - smaller.seconds : null,
      };
    }) || [];
  // Keep each shared login contiguous, then deal roles across waves to balance slot use.
  if (pick?.waves) {
    const probes = roles.slice(base.length).sort((a, b) => (lanes[a.id] || 0) - (lanes[b.id] || 0));
    probes.forEach((role, i) => { role.wave = 1 + i % pick.waves; });
  }
  const omitted = (pick?.omitted || risks).map((key) => {
    let reason = 'No feasible combination under the selected constraints';
    if (!candidates[key].length) reason = unavailable[key] || 'No eligible specialist';
    else if (pick && input.size === mandatory.length) reason = 'Mandatory roles fill the requested seats';
    else if (alternatives.some((row) => row.roles.some((r) => r.key === key))) reason = 'Lower priority for this mode or size';
    return { key, reason };
  });
  return {
    picks,
    roles,
    alternatives,
    omitted,
    blockers: [...reasons],
    mandatory,
    eligible: available.length,
    capacity,
    inventory: agents.map(({ id, provider, model, approval, reason, samples }) => ({
      id,
      provider,
      model,
      approval,
      reason: reason || (available.some((a) => a.id === id) ? null : 'Outside shortlist or providers'),
      samples,
    })),
    assumptions:
      'Low confidence. One cold load (1k discovery), 1.2k shared input plus criteria/check bytes, 250 coordination tokens per handoff, one lead rework and reviewer retest. No cache credit. Prices are estimates, not holds. Provider reachability, approval waits, actual usage and expertise unknown. Distinct instances do not prove independence of judgment.',
  };
}
