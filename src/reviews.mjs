// All mutations below run inside Tasks.command's writer transaction. A review
// is not a runner attempt, or a mutable field copied into the next revision.
import { realpathSync } from 'node:fs';
import { storedTaskPath } from './db.mjs';
import { inspectCheckouts, readGit } from './task-checkout.mjs';
import { randomUUID } from 'node:crypto';
import { checks, digest, ensure, project, snapshot, verify } from './review-git.mjs';
import { redactSecrets } from './public/assets/redact.js';

// No automatic host paths or credential material in shared review notes.
export const reviewText = (value) =>
  redactSecrets(value).replace(/(?:^|[\s("'`])(?:[a-z]:[\\/]|~?\/)[^\s)"'`]+/gi, ' [local path]');

const now = () => new Date().toISOString();
const permitted = (ok) => ensure(ok, 'Not permitted for this review', 403);
function field(s) {
  ensure(typeof s === 'string' && s.trim() && s.length <= 500, 'Supply each review field (1–500 characters)', 400);
  return reviewText(s.trim());
}
const contract = (t) => ({
  task: t.id,
  workspace: t.workspace,
  channel: t.channel,
  owner: t.owner,
  author: t.uid,
  reviewer: t.reviewer,
  reviewer_uid: t.reviewer_uid,
  base: t.base,
  result: t.result,
  criteria: t.criteria,
  scope: t.paths,
  dependencies: t.dependencies,
  ...(t.inputs ? { inputs: t.inputs } : {}),
  checks: t.checks,
});
const same = (a, b) => digest(a) === digest(b);
const validReceipt = (r, id, d) =>
  r?.id === id &&
  r.artifact === d.artifact &&
  r.candidate === d.manifest.candidate &&
  r.provenance === 'local-object-v1' &&
  r.environment &&
  Number.isSafeInteger(r.started) &&
  Number.isSafeInteger(r.ended) &&
  r.started <= r.ended &&
  r.output_digest === digest([r.outcome, r.summary]);

export class Reviews {
  constructor(tasks) {
    this.tasks = tasks;
    this.db = tasks.db;
  }
  sql(q) {
    return this.tasks.sql(q);
  }
  project(t) {
    const row = this.sql('SELECT * FROM review_projects WHERE task=?').get(t.id);
    return row && { ...row, root: storedTaskPath(row.root), repo: storedTaskPath(row.repo) };
  }
  cwd(t) {
    return this.db.getWorkspace(t.workspace)?.cwd;
  }
  // Evidence is local to one request. Rebind it to the current rows after
  // the asynchronous reads, before any write, approval or Git mutation.
  key(t, p, candidate) {
    return digest([t.id, t.revision, t.base, t.paths, t.artifact, t.rework, this.cwd(t), p.root, p.repo, p.branch, candidate]);
  }
  async observe(roots, { states = new Map(), command, actor } = {}) {
    const observed = new Map(),
      visited = new Set(),
      pending = [...roots];
    while (pending.length) {
      const t = pending.pop();
      if (!t || visited.has(t.id)) continue;
      visited.add(t.id);
      if (visited.size > roots.length + 128) break;
      for (const id of t.dependencies) {
        if (visited.has(id)) continue;
        const parent = this.tasks.task(id);
        if (parent?.channel === t.channel && parent.workspace === t.workspace) pending.push(parent);
      }
      if (!t.review) continue;
      const action = command?.id === t.id ? command.action : null;
      const submitting = action === 'submit' && actor?.uid === t.uid;
      const artifact = action === 'claim' ? t.rework : t.artifact;
      if (!artifact && !submitting) continue;
      try {
        const p = this.project(t),
          cwd = this.cwd(t);
        const d = artifact ? this.load(t, artifact).d : null;
        const candidate = submitting ? command.candidate : d.manifest.candidate;
        const key = this.key(t, p, candidate);
        if (!states.has(cwd)) states.set(cwd, (await inspectCheckouts([cwd])).get(cwd));
        if (d?.integrated) {
          const target = states.get(cwd);
          ensure(
            target?.common === p.repo && target.root === p.root && target.ref === 'refs/heads/' + p.branch,
            'Integrated target changed',
          );
          await readGit(cwd, 'merge-base', '--is-ancestor', candidate, target.head);
          observed.set(t.id, { key, integrated: candidate });
          continue;
        }
        const source = await snapshot(cwd, p, t, candidate, states);
        const receipts =
          action === 'verify' && actor?.local && command.artifact === artifact && !d.receipts
            ? await verify(p.root, d.manifest, artifact)
            : undefined;
        observed.set(t.id, { key, source, receipts });
      } catch (error) {
        observed.set(t.id, { error });
      }
    }
    return observed;
  }
  evidence(t, candidate, observed) {
    const item = observed?.get(t.id);
    if (item?.error?.status === 409) throw item.error;
    ensure(item && item.key === this.key(t, this.project(t), candidate), 'Review evidence changed. Refresh and inspect.');
    return item;
  }
  configure(t, a, actor, states) {
    permitted(actor.local);
    ensure(t.paths.length && t.base && t.mode === 'exclusive', 'Independent review needs an exclusive Git scope and full base');
    const p = project(this.cwd(t), t.base, states);
    this.db.assertNoIntegration(t.workspace, p.repo);
    const prior = this.project(t);
    ensure(!prior || (prior.repo === p.repo && prior.root === p.root), 'Project identity changed');
    ensure(
      !this.sql('SELECT repo FROM review_projects WHERE active=1 AND task<>?')
        .all(t.id)
        .some((row) => storedTaskPath(row.repo) === p.repo),
      'Another review protects this repository',
    );
    this.sql(
      `INSERT INTO review_projects(task,root,repo,branch) VALUES(?,?,?,?)
      ON CONFLICT(task) DO UPDATE SET active=1,branch=excluded.branch`,
    ).run(t.id, p.root, p.repo, p.branch);
    t.review = true;
    t.result = reviewText(t.result);
    t.criteria = reviewText(t.criteria);
    t.reviewer = field(a.reviewer ?? t.reviewer);
    t.reviewer_uid = this.tasks.member(t.reviewer, t);
    ensure(t.reviewer_uid && t.reviewer_uid !== 'local-owner', 'Choose a separate room reviewer');
    ensure(
      !this.sql(
        `SELECT 1 FROM task_events WHERE task=? AND
          ((action='accept' AND (uid=? OR actor=?)) OR
           (action='assign' AND (json_extract(specification,'$.target_uid')=? OR json_extract(specification,'$.target')=?)))`,
      ).get(t.id, t.reviewer_uid, t.reviewer, t.reviewer_uid, t.reviewer),
      'A previous author cannot review this task',
    );
    t.checks = a.checks ?? t.checks ?? [checks[0]];
    ensure(
      Array.isArray(t.checks) &&
        t.checks.length &&
        t.checks.length <= checks.length &&
        new Set(t.checks).size === t.checks.length &&
        t.checks.every((c) => checks.includes(c)),
      'Choose supported checks',
      400,
    );
  }
  invalidate(t, why) {
    if (t.artifact) this.sql('UPDATE reviews SET invalid=coalesce(invalid,?) WHERE artifact=?').run(why, t.artifact);
  }
  // Withdrawing an expired review releases the grant. Keep only an immutable
  // starting point for the same author to inspect and claim again.
  withdrawExpired(t, g) {
    const artifact = t.artifact || t.rework;
    if (!artifact || !g?.held || g.expires > Date.now() || g.uid !== t.uid) return;
    const saved = this.sql(
      `UPDATE reviews SET invalid='Withdrawn on expiry'
       WHERE task=? AND artifact=? AND author_token=? AND json_extract(doc,'$.manifest.generation')=?
       AND (invalid IS NULL OR invalid='Returned for rework')`,
    ).run(t.id, artifact, g.credential, g.generation);
    if (saved.changes) return artifact;
  }
  reclaim(t, token, g, states, observations) {
    const row = this.load(t, t.rework),
      m = row.d.manifest;
    permitted(token && token === row.author_token);
    const withdrawn = !g && row.invalid === 'Withdrawn on expiry';
    const held = g?.held && g.generation === m.generation && g.expires > Date.now() && g.uid === t.uid &&
      row.invalid === 'Returned for rework' && g.credential === token;
    ensure(
      (held || withdrawn) &&
        this.credential(token, t.owner, t.uid, t) &&
        this.tasks.member(t.reviewer, t) === t.reviewer_uid &&
        Object.entries(contract(t)).every(([key, value]) => same(m[key], value)),
      'Rework authority changed; reconcile',
    );
    const s = this.evidence(t, m.candidate, observations).source;
    const p = this.project(t);
    ensure(
      s.target === m.target && s.linked === m.linked && m.location === digest([s.source, s.sourceBranch, p.repo, p.branch]),
      'Rework checkout changed',
    );
    if (held) this.tasks.release(t, false, states);
    if (t.status === 'blocked') {
      t.status = 'accepted';
      t.revision++;
    }
    t.returned = t.rework;
    this.tasks.acquire(t, token, states);
    delete t.rework;
  }
  // Rework resumes the exact reviewed checkout. Keep the original assignment
  // base for the next whole-patch comparison.
  returned(t) {
    if (!t.returned) return null;
    const row = this.load(t, t.returned);
    const m = row.d.manifest;
    ensure(
      ['Returned for rework', 'Withdrawn on expiry'].includes(row.invalid) && digest(m) === t.returned && m.author === t.uid,
      'Rework changed',
    );
    return m;
  }
  matches(t, state, main) {
    const p = this.project(t);
    const m = this.returned(t);
    return !!(
      p?.active &&
      main?.root === p.root &&
      main.common === p.repo &&
      main.ref === 'refs/heads/' + p.branch &&
      main.head === (m?.target ?? t.base) &&
      state?.common === p.repo &&
      state.head === (m?.candidate ?? t.base) &&
      state.ref.startsWith('refs/heads/') &&
      (!m || m.location === digest([state.root, state.ref.slice('refs/heads/'.length), p.repo, p.branch]))
    );
  }
  submit(t, a, actor, token, g, note, observations) {
    permitted(token && token === g?.credential && actor.uid !== t.reviewer_uid && actor.name !== t.reviewer && !actor.local);
    const p = this.project(t);
    ensure(g.root === p.root && p.repo === g.repo && p.active, 'Wrong project');
    const s = this.evidence(t, a.candidate, observations).source;
    const manifest = {
      ...contract(t),
      submission: randomUUID(),
      submitted: now(),
      assignment: t.revision,
      generation: g.generation,
      candidate: a.candidate,
      checkout: s.checkout,
      linked: s.linked,
      target: s.target,
      changed: s.changed,
      location: digest([s.source, s.sourceBranch, p.repo, p.branch]),
      note_digest: digest(note),
    };
    const artifact = digest(manifest);
    const doc = { manifest, artifact, submission_note: note, prediction: t.prediction || null };
    this.sql('INSERT INTO reviews(artifact,task,doc,author_token) VALUES(?,?,?,?)').run(
      artifact,
      t.id,
      JSON.stringify(doc),
      token,
    );
    t.artifact = artifact;
  }
  load(t, artifact = t.artifact) {
    const row = this.sql('SELECT * FROM reviews WHERE task=? AND artifact=?').get(t.id, artifact ?? '');
    ensure(row, 'Unknown review attempt', 404);
    return { ...row, d: JSON.parse(row.doc) };
  }
  save(d) {
    this.sql('UPDATE reviews SET doc=? WHERE artifact=?').run(JSON.stringify(d), d.artifact);
  }
  credential(token, name, uid, t) {
    return (
      this.tasks.member(name, t) === uid &&
      !!this.sql(
        `SELECT 1 FROM participant_tokens JOIN task_credentials ON token=id
      WHERE token=? AND uid=? AND agent_id=? AND revoked_at IS NULL`,
      ).get(token, uid, name)
    );
  }
  // Integration adds a postcondition, never a replacement review. The seal
  // binds the exact credential rows, inspection, receipts and operator decision.
  seal({ d, author_token, reviewer_token }) {
    const evidence = { ...d };
    delete evidence.integrated;
    return digest([author_token, reviewer_token, evidence]);
  }
  consumable(t, integrating, observations, preparing) {
    if (t.status !== 'completed' || !t.clearance || !t.artifact) return false;
    try {
      // The caller already checked every ancestor in postorder.
      return this.report(t, this.load(t), { integrating, dependency: true, blocked: [], observations, preparing }).summary.ready;
    } catch {
      return false;
    }
  }
  current(t, row, { integrating = false, observations, preparing = false } = {}) {
    const { d, author_token, reviewer_token, invalid } = row,
      m = d.manifest;
    ensure(!invalid, invalid);
    ensure(
      t.artifact === row.artifact &&
        row.artifact === d.artifact &&
        digest(m) === d.artifact &&
        digest(d.submission_note) === m.note_digest &&
        Object.entries(contract(t)).every(([k, v]) => same(m[k], v)),
      'Stale artifact or rubric',
    );
    ensure(
      this.tasks.accessible(t) &&
        this.credential(author_token, t.owner, t.uid, t) &&
        this.tasks.member(t.reviewer, t) === t.reviewer_uid &&
        (!d.accepted || this.credential(reviewer_token, t.reviewer, t.reviewer_uid, t)),
      'Author or reviewer authority expired',
    );
    const p = this.project(t);
    if (!integrating) this.db.assertNoIntegration(t.workspace, p.repo);
    if (t.status === 'completed') ensure(t.clearance === this.seal(row), 'Completion evidence missing or changed; reassess');
    if (d.integrated) {
      ensure(
        t.status === 'completed' &&
          !p.active &&
          m.target === (m.linked ? m.base : m.candidate) &&
          m.checkout === m.candidate &&
          d.integrated === m.candidate &&
          this.sql(
            `SELECT 1 FROM task_events WHERE task=? AND revision=?
          AND action='integrated' AND uid='local-owner' AND note=?`,
          ).get(t.id, t.revision, m.candidate),
        'Integration evidence missing or changed; inspect repository',
      );
      if (!preparing)
        ensure(
          this.evidence(t, m.candidate, observations).integrated === m.candidate,
          'Target no longer includes the reviewed commit',
        );
      return;
    }
    ensure(p.active, 'Review no longer active');
    if (t.status !== 'completed') {
      const g = this.tasks.grant(t.id);
      ensure(
        t.status === 'submitted' &&
          g?.held &&
          g.generation === m.generation &&
          g.expires > Date.now() &&
          g.credential === author_token,
        'Scope expired or changed',
      );
    }
    if (preparing) return;
    const s = this.evidence(t, m.candidate, observations).source;
    ensure(
      m.location === digest([s.source, s.sourceBranch, p.repo, p.branch]) &&
        m.target === s.target &&
        m.checkout === s.checkout &&
        same([...m.changed].sort(), s.changed) &&
        s.linked === m.linked,
      'Checkout changed',
    );
    return s;
  }
  report(t, row, { integrating = false, dependency = false, strict = false, blocked, observations, preparing } = {}) {
    const { d } = row,
      blockers = [];
    let source;
    if (d.integrated && !dependency) blockers.push('Integrated history only');
    try {
      source = this.current(t, row, { integrating, observations, preparing });
    } catch (e) {
      if (strict) throw e;
      blockers.push(e.status === 409 ? e.message : 'Evidence unavailable');
    }
    const open = this.sql('SELECT count(*) n FROM review_findings WHERE task=? AND disposition IS NULL').get(t.id).n;
    if (t.risks || open) blockers.push(`Resolve ${t.risks + open} finding(s)`);
    if (this.tasks.pending(t.id).length || (blocked ?? this.tasks.prerequisites(t, { integrating, observations }).blocked).length)
      blockers.push('Attempt or prerequisite pending');
    if (!d.accepted) blockers.push('Reviewer must accept');
    if (d.inspected !== d.manifest.candidate) blockers.push('Attest exact inspection');
    if (d.verdict !== 'PASS') blockers.push(d.verdict ? `${d.verdict}: request a new attempt` : 'Static verdict missing');
    if (d.verdict === 'PASS' && (!d.inspection || !d.decided || !d.reason)) blockers.push('Incomplete static evidence');
    const progress = t.checks.map((id, i) => {
      const r = d.receipts?.[i];
      const state = !r
        ? 'missing'
        : !validReceipt(r, id, d) || digest(d.receipts) !== d.receipt_digest
          ? 'mismatched'
          : r.outcome;
      if (state !== 'passed') blockers.push(`${id}: ${state}`);
      return { id, state };
    });
    if (d.assertions?.some((r) => r.outcome !== 'passed')) blockers.push('Contrary external evidence; reassess');
    if (d.receipts && d.receipts.length !== t.checks.length) blockers.push('Check set changed');
    const verified = blockers.length === 0;
    const receipt = this.sql(
      `SELECT json_extract(receipt,'$.operational_digest') AS hash FROM task_events
       WHERE task=? AND action='accept-ops' AND uid='local-owner' AND json_extract(receipt,'$.artifact')=?`,
    ).get(t.id, d.artifact);
    const op = d.operational;
    const accepted =
      receipt &&
      op &&
      op.artifact === d.artifact &&
      op.candidate === d.manifest.candidate &&
      op.by === 'local-owner' &&
      op.outcome === 'passed' &&
      op.checks === d.receipt_digest &&
      receipt.hash === digest(op);
    if (!accepted)
      blockers.push(
        receipt || op
          ? 'Operational evidence missing or changed; request rework'
          : d.deferred
            ? 'Operational check deferred'
            : 'Operator acceptance required',
      );
    return {
      source,
      summary: {
        artifact: d.artifact,
        candidate: d.manifest.candidate,
        verdict: d.verdict,
        inspected: d.inspected,
        accepted: d.accepted,
        integrated: d.integrated,
        open,
        progress,
        blockers,
        verified,
        ready: !blockers.length,
        operational: accepted ? op : undefined,
        operational_digest: receipt?.hash,
        operational_invalid: !accepted && !!(receipt || op),
        deferred: d.deferred,
      },
    };
  }
  // Board and detail validation never relies on stored readiness. Older
  // evidence is fetched deliberately by digest.
  detail(t, { evidence: artifact, before_finding, before_artifact } = {}, blocked, observations) {
    const history = this.sql(
      `SELECT artifact,invalid,json_extract(doc,'$.manifest.candidate') candidate,
      json_extract(doc,'$.verdict') verdict,json_extract(doc,'$.integrated') integrated FROM reviews WHERE task=? AND
      (? IS NULL OR rowid < (SELECT rowid FROM reviews WHERE task=? AND artifact=?))
      ORDER BY rowid DESC LIMIT 21`,
    ).all(t.id, before_artifact ?? null, t.id, before_artifact ?? null);
    const current = t.artifact ? this.report(t, this.load(t), { blocked, observations }).summary : null;
    const id = artifact || t.artifact;
    const evidence = id ? this.load(t, id).d : null;
    const findings = this.sql(
      `SELECT id,artifact,doc,disposition FROM review_findings WHERE task=? AND (artifact=? OR disposition IS NULL)
      AND (? IS NULL OR (disposition IS NULL,rowid) <
        (SELECT disposition IS NULL,rowid FROM review_findings WHERE task=? AND id=?))
      ORDER BY disposition IS NULL DESC,rowid DESC LIMIT 21`,
    ).all(t.id, id || '', before_finding ?? null, t.id, before_finding ?? null);
    return {
      active: !!this.project(t)?.active,
      current,
      history: history.slice(0, 20),
      before_artifact: history.length > 20 ? history[19].artifact : null,
      evidence,
      findings: findings.slice(0, 20).map(({ doc, ...f }) => ({ ...f, ...JSON.parse(doc) })),
      before_finding: findings.length > 20 ? findings[19].id : null,
    };
  }
  // A cancelled job can release its fence without certifying a commit. A
  // direct review has no linked checkout to merge. Observe its exact HEAD.
  retire(t, artifact, observations) {
    ensure(this.project(t)?.active, 'Project review is no longer active');
    if (t.status === 'cancelled') {
      this.sql('UPDATE review_projects SET active=0 WHERE task=?').run(t.id);
      return;
    }
    ensure(artifact && t.artifact === artifact, 'Inspect the completed review');
    const row = this.load(t);
    const { summary, source } = this.report(t, row, { observations });
    ensure(
      summary.ready && source && !source.linked && source.target === summary.candidate,
      'Only a verified direct checkout can be recorded',
    );
    this.record(t, summary.candidate);
  }
  record(t, head) {
    const latest = this.load(t);
    latest.d.integrated = head;
    this.save(latest.d);
    this.sql('UPDATE review_projects SET active=0 WHERE task=?').run(t.id);
    this.tasks.event(t, { name: this.db.defaultHuman, uid: 'local-owner' }, 'integrated', { note: head });
  }
  async authorizeMerge(task, merge) {
    const observations = await this.observe([this.tasks.task(task)]);
    return this.tasks.transaction(() => this.#authorizeMerge(task, merge, observations));
  }
  #authorizeMerge(task, merge, observations) {
    const t = this.tasks.task(task),
      p = this.project(t);
    ensure(t.status === 'completed' && t.artifact, 'Complete independent review first');
    const row = this.load(t),
      { source, summary } = this.report(t, row, { integrating: true, observations });
    ensure(
      summary.ready &&
        source?.linked &&
        ['merge', 'ff-only'].includes(merge.strategy) &&
        !merge.remove_after &&
        merge.reviewed === summary.candidate &&
        merge.expected_head === summary.candidate &&
        merge.expected_base === p.branch &&
        realpathSync.native(merge.source) === source.source &&
        realpathSync.native(merge.target) === p.root,
      'Refresh exact reviewed source and target; fast-forward only',
    );
    return async (result) => {
      ensure(result?.merged, 'Git outcome uncertain; preserve reservation');
      const actual = project(p.root, summary.candidate, await inspectCheckouts([p.root]));
      ensure(actual.repo === p.repo && actual.branch === p.branch, 'Target changed; preserve reservation');
      return () => this.record(this.tasks.task(task), actual.head);
    };
  }
  act(t, a, actor, token, note, observations) {
    const reviewer = actor.uid === t.reviewer_uid && actor.name === t.reviewer && token;
    const action = a.action;
    if (action === 'predict') {
      permitted(reviewer);
      ensure(
        !t.prediction && !t.artifact && ['accepted', 'working'].includes(t.status) && note,
        'Predict once before submission',
      );
      t.prediction = { note, at: now(), uid: actor.uid };
      return;
    }
    const row = this.load(t, a.artifact || ''),
      { d } = row;
    if (action === 'defect') {
      permitted(actor.local || token);
      ensure(['minor', 'major', 'critical'].includes(a.severity), 'Choose severity', 400);
      const finding = {
        severity: a.severity,
        reproducer: field(a.reproducer),
        expected: field(a.expected),
        observed: field(a.observed),
        by: actor.name,
        uid: actor.uid,
        at: now(),
      };
      this.sql('INSERT INTO review_findings VALUES(?,?,?,?,NULL)').run(randomUUID(), t.id, d.artifact, JSON.stringify(finding));
      if (t.artifact && this.load(t).d.verdict === 'PASS') this.invalidate(t, 'New finding after PASS; reassess');
      return;
    }
    if (action === 'dispose') {
      permitted(actor.local);
      ensure(
        note &&
          this.sql('UPDATE review_findings SET disposition=? WHERE id=? AND task=? AND artifact=? AND disposition IS NULL').run(
            note,
            field(a.finding_id),
            t.id,
            d.artifact,
          ).changes,
        'Explain disposition of an open finding',
      );
      return;
    }
    ensure(t.status === 'submitted' && a.artifact === t.artifact, 'Not the active submission');
    if (action === 'revise') {
      permitted(actor.local);
      const g = this.tasks.grant(t.id);
      ensure(
        note &&
          g &&
          g.expires > Date.now() &&
          g.generation === a.generation &&
          !this.tasks.pending(t.id).length &&
          this.credential(row.author_token, t.owner, t.uid, t) &&
          !row.invalid?.includes('authority'),
        'Inspect grant and explain rework or reconcile',
      );
      this.sql("UPDATE reviews SET invalid='Returned for rework' WHERE artifact=?").run(d.artifact);
      t.status = 'accepted';
      t.revision++;
      t.reason = note;
      delete t.returned;
      t.rework = t.artifact;
      delete t.artifact;
      delete t.prediction;
      return;
    }
    if (action !== 'accept-ops') this.current(t, row, { observations });
    if (action === 'assert-check') {
      permitted(token && (token === row.author_token || token === row.reviewer_token));
      ensure(
        t.checks.includes(a.check_id) &&
          ['passed', 'failed', 'skipped', 'uncertain'].includes(a.outcome) &&
          note &&
          /^[a-f0-9]{64}$/.test(a.output_digest) &&
          typeof a.output_digest === 'string' &&
          Number.isSafeInteger(a.started) &&
          Number.isSafeInteger(a.ended) &&
          a.started <= a.ended,
        'Supply check, outcome, timestamps and digest',
        400,
      );
      d.assertions ??= [];
      ensure(d.assertions.length < 8, 'Assertion limit reached');
      d.assertions.push({
        id: a.check_id,
        by: actor.uid,
        artifact: d.artifact,
        candidate: d.manifest.candidate,
        provenance: 'external-unverified',
        started: a.started,
        ended: a.ended,
        environment: field(a.environment),
        outcome: a.outcome,
        output_digest: a.output_digest,
        note,
      });
    } else if (action === 'review-accept') {
      permitted(reviewer);
      ensure(!d.accepted, 'Already accepted');
      d.accepted = now();
      this.sql('UPDATE reviews SET reviewer_token=? WHERE artifact=?').run(token, d.artifact);
    } else if (action === 'review-inspect' || action === 'verdict') {
      permitted(reviewer && d.accepted && token === row.reviewer_token);
      ensure(a.inspected === d.manifest.candidate && note, 'Supply exact inspected SHA and review notes');
      if (action === 'review-inspect') {
        ensure(!d.inspected, 'Inspection already recorded');
        d.inspected = a.inspected;
        d.inspection = note;
      } else {
        ensure(
          d.inspected === a.inspected && !d.verdict && ['PASS', 'REWORK', 'BLOCKED'].includes(a.verdict),
          'Inspect first; one verdict per attempt',
        );
        if (a.verdict === 'PASS')
          ensure(
            !t.risks && !this.sql('SELECT 1 FROM review_findings WHERE task=? AND disposition IS NULL').get(t.id),
            'Resolve findings first',
          );
        d.verdict = a.verdict;
        d.reason = note;
        d.decided = now();
      }
    } else {
      permitted(actor.local);
      if (action === 'verify') {
        ensure(!d.receipts, 'Checks already observed; new attempt required');
        d.receipts = this.evidence(t, d.manifest.candidate, observations).receipts;
        ensure(d.receipts, 'Refresh the exact review before running checks');
        d.receipt_digest = digest(d.receipts);
      } else if (action === 'defer') {
        ensure(!d.operational && !d.deferred && note, 'Describe the operational check');
        const owner = field(a.responsible);
        ensure(this.tasks.member(owner, t), 'Name a current room member');
        ensure(
          Number.isSafeInteger(a.due_at) && a.due_at > Date.now() && Number.isFinite(new Date(a.due_at).getTime()),
          'Supply a future deadline in Unix milliseconds',
          400,
        );
        d.deferred = { owner, due_at: a.due_at, due: a.due === undefined || a.due === '' ? '' : field(a.due), note };
      } else if (action === 'accept-ops') {
        const { summary } = this.report(t, row, { blocked: [], strict: true, observations });
        ensure(
          !d.operational && !summary.operational_invalid && summary.verified,
          'Need current PASS, local checks and operator evidence',
        );
        ensure(a.candidate === d.manifest.candidate && a.outcome === 'passed', 'Attest a pass on the exact candidate');
        d.operational = {
          by: actor.uid,
          at: now(),
          artifact: d.artifact,
          candidate: a.candidate,
          checks: d.receipt_digest,
          check_id: field(a.check_id),
          environment: field(a.environment),
          observed: field(a.observed),
          outcome: a.outcome,
          note,
        };
      } else ensure(false, 'Unknown review action', 400);
    }
    this.save(d);
    if (action === 'accept-ops') return digest(d.operational);
  }
}
