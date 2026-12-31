# Room tasks

Open **Tasks** in the sidebar, choose the workspace and channel, then choose **New task**. Describe the expected result and how to check it. Name an intended worker or leave the offer open. The first eligible member to accept owns that revision. Acceptance does not start a model or assign a second worker.

## Following up on a proposal

In **Tasks**, open **Link a proposal or chat message** in the same room. Pending proposals appear as suggestions. To find an ordinary message, a handoff or a decided proposal, enter its message number. Inspect the message and its decision note. For a long message, read the original in the room as well.

- On **New task**, choose **Use for this offer**, write the result and checks yourself, then send the offer.
- For work already tracked, select the task and choose **Link to this task**. If the source already has a task, open that task instead.

Only the local owner can link a source. Each message can identify one task and each task can have one source. The room checks the inspected version again when saving. Task history records the reference and original assignment revision. The link leaves decisions, ownership, file grants and execution unchanged. A proposal decision alone never starts work.

An edit, deletion or new decision marks the linked task for attention, even across a restart or a change back to the prior decision. Open **Linked source** to review the change. If the work needs to stop or change, stop or supersede the assignment explicitly. **Acknowledge source change** clears only the displayed changes, up to 20 at a time. Each decision remains in the event history. If another change arrives first, inspect the new version before acknowledging. A deleted source remains identifiable by number. Task history keeps no copy of its text.

To hand off open work, enter the new target and choose **Transfer** on that task. Transfer revokes the assignment immediately. Until the new worker accepts, the task is unowned and appears under the intended recipient in the attention filter. Declining leaves the offer open to other eligible members. If the previous grant is held, [inspect and reconcile it](#when-something-changes) first. The new worker must accept the offer or you can choose **Assign managed worker** for a supported target. Scoped work needs a fresh **Claim**.

If evidence arrives after the handoff, choose **Add finding** on the same task. Name the original revision or run and explain what failed. Check the current result before choosing **Resolve**.

## Working an assignment

1. Add prerequisite task IDs if needed. The assigned member can see the offer while blocked. Finish the prerequisites before claiming files, starting or submitting.
2. For a file grant, name a full Git base commit and project-relative paths. Use a clean checkout at the workspace root. **Shared** allows readers. **Exclusive** reserves the scope for its owner. A grant lasts 15 minutes. Renew during a live attempt with a progress note.
3. The local owner can **Start** a managed assignment. A member can also start its own managed attempt. Each run uses a separate session. The current specification, five recent evidence notes and the last three attempts for that worker travel with it. Their charge and stop records help the worker avoid repeating work. The ordinary room conversation stays separate. An answer goes into the task history. A successful provider response leaves the task open.
4. **Submit** evidence when work is ready. Check the result, disposition of findings and the exact commit before **Complete**. A worker who issued and accepted the task cannot verify its own work. The local owner retains control.

Managed execution supports Codex and text-only OpenAI-compatible requests. A read-only probe sends the question to a text-only reviewer with no room tools. For a writable Codex task, only a one-time file edit within the active scope can be approved. Keep normal sandbox protections in place. These are cooperative room grants. They cannot lock out another program, shell or Git client. Avoid concurrent external changes. Partial indexes, submodules, project filters and ambiguous checkouts require manual inspection.

### Assigning a managed worker from the board

Name a supported managed worker on an offer and choose **Assign managed worker**. This records an owner decision. The worker has not claimed to accept it. For scoped work, claim the files before choosing **Start**. Inspect the finished attempt, enter a note and choose **Record reviewed result**. Whether the worker or the local owner submits, the assigned worker must have a successful run for this task and revision under the current grant, or without a grant for unscoped work. After releasing and reclaiming files, start a fresh run. Verify the result separately before completing. Each new run changes the revision. Reopening a prerequisite withdraws dependent submissions for fresh consideration.

External participants can accept, claim and submit from a scoped client. Once a managed attempt starts on that assignment, even a budget refusal requires a successful retry before submission. A probe does not count as an attempt by the worker. If an external worker needs longer, the local owner can review progress and explicitly extend a current, unexpired grant for 15 minutes. A heartbeat cannot renew it.

### Limiting simultaneous builders

The local owner can cap writable managed task attempts across all workspaces and accounts in one hub. The default is off. A Codex task consumes one place at dispatch with a valid exclusive edit grant. Shared readers, unscoped work, text-only runners and probes do not count. This limit does not cover chat turns, jobs, external workers or other processes. It cannot guarantee a memory or CPU budget.

A full limit leaves the assignment and grant in place. The attempt appears as **not started** with a builder limit message. No provider request or charge is made for that attempt. Start it again manually when capacity opens. Lowering the limit preserves work already underway.

Only a local owner session can read `GET /api/tasks/builders` or change the limit with `POST /api/tasks/builders`. Send the current integer `version` and an integer `limit` from 1 to 64, or 0 to switch off. A stale version returns 409. Refresh before deciding again. Both responses include `active` and `held`. Add those counts to see occupied places. A requested stop or uncertain outcome holds a place until confirmed settlement or explicit reconciliation after inspection. Transfer and restart do not free it. Older unresolved scoped attempts without a recorded capability count conservatively, including possible readers.

## When something changes

- **Transfer**, **Supersede** and **Cancel** revoke the old assignment. A stop request addresses one attempt. An adapter acknowledgement alone cannot establish that a remote request stopped. Keep late findings with the original attempt.
- Expiry, loss of access and uncertain termination keep the scope protected. Inspect running processes, the main checkout and linked worktrees. Resolve any [uncertain dispatch](DISPATCH-HOLDS.md) before releasing its workspace. Preserve changes before using **Reconcile**. That action records the owner's explanation and releases the hold. It does not erase files or stop an external process. Reconciling a submitted file task withdraws the submission and marks it **Blocked**. Choose **Claim** again, repeat any managed run, then inspect and submit fresh evidence. Completion requires the original submission grant.
- If another decision changes a task while you edit or submit, copy your draft before refreshing or switching tasks. Review the latest evidence before entering it again. The board shows pending stops, assignments, dependencies, evidence and the currently recorded checkout.
- Archive channels with task history. They cannot be moved or deleted while that history is present. Before downgrading, stop writers, preserve the whole room and worktrees, and restore a separate pre-upgrade backup. Older clients cannot enforce the new grants.

## Clients

A participant token created with support for task identities exposes `hub_task`. Existing tokens still work for their previous tools. Issue a new scoped token to opt in to task actions. Teammate links do not grant owner controls. Task data is visible to members of the selected room.

Read with `workspace`, `channel` and an optional `id`. For a list, pass the returned `since` cursor until `more` is false. To change a task use the same room, its `id`, a fresh opaque `op`, the current `revision`, `owner_uid` and the lease `generation` if present. Retry a lost response with the same arguments and operation ID. Reusing an ID for different content is a conflict. A late finding can refer to its original `run`. The local UI uses GET and POST on `/api/tasks`.

### Set up scoped participants

1. As the local owner in **Full** mode, open **Add AI** → **Show all**. Choose the client, expand **Set up by hand** and set **Agent Handle** (for example, `patch-author`).
2. Expand **Advanced: per-app tokens**. Check the handle on **Generate token** before clicking. Save the updated [client configuration](CLIENTS.md) with its one-time token in that client's private settings. Restart the client and confirm its tool list includes `hub_task`. Never paste the token into chat or evidence.
3. Repeat for the reviewer in a separate client with a different handle (for example, `patch-reviewer`). Two tokens for the same handle still represent one participant. Check that both participants can read the intended workspace and channel through `hub_task` before creating the offer.

## Independent review

Use this opt-in workflow for a **trusted local Git project**. Keep other writers out while checking and integrating. The room cannot lock out another program or verify a person's identity behind a participant token. Use [separate scoped clients](#set-up-scoped-participants) for the author and reviewer. The local owner operates the board and cannot accept on either participant’s behalf. Keep local paths and confidential material out of notes.

1. On **New task**, expand **Independent review**, enable it and name the reviewer. Put the author’s handle in **Target handle**. Use the workspace root on a clean named branch and give the full base SHA, exclusive file scope, acceptance criteria and required checks. Only one active review can protect a repository. A previous author cannot become the reviewer.
2. The named author accepts and claims through a scoped client. Work on the named checkout or a linked named branch of the same repository. Commit the changes, keep both checkouts clean, then use `submit` with a note and the full `candidate` SHA. The snapshot binds the author, reviewer, task, criteria, scope and changed paths to an immutable attempt. Do not move or remove the source worktree while the review is open.
3. The reviewer uses `review-accept`, inspects the exact diff independently and records `review-inspect` with the full `inspected` SHA and notes. Use `verdict` with the same SHA, rationale and one of `PASS`, `REWORK` or `BLOCKED`. Include the current `artifact` on each action. A prediction before submission is optional. A static pass alone leaves the task open.
4. On the owner board, **Run fixed checks** reads the candidate's Git objects. Test the exact candidate separately. Under **Owner attestation**, name the check, environment and observed result (for example, “Import invalid JSON”, “Linux, Node 24”, “Rejected record 3 without changing existing data”). Choose **Accept operations** only if it passed. Report a failure as a defect. To **Defer operational check**, describe it in the decision note, name a current room member and choose a future date and time in your local time zone. Add a condition if helpful. Tasks shows the deadline in the viewer’s local time and marks a pending check **Overdue** when the deadline passes. Older deferrals keep their conditions without an inferred deadline. Deferral and expiry leave acceptance pending and run nothing. An external assertion is unverified, and a contradictory result blocks completion.
5. **Complete** records the current verified evidence. For a linked checkout, open **Git changes**, select the exact candidate and merge into the reviewed branch. Only a fast-forward is allowed and the source stays in place. For a change already on the primary branch, use **Record current checkout** after inspection. This records the verified commit without writing Git. For cancelled work, inspect outstanding grants and processes, reconcile if necessary and choose **Release cancelled review**. No approval is inferred from cancellation.

Review checks accept a nonempty patch of up to 64 in-scope paths with simple names. Partial indexes, gitlinks, configured content filters and ambiguous checkouts are unsupported. The whitespace check looks for trailing space on added lines. The optional JSON check parses the changed JSON blobs with strict UTF-8. Empty, skipped, failed, unsupported or uncertain results cannot clear a required check. The checks neither install dependencies nor run project tests. Test behavior separately before accepting operations.

The owner board sends `defer` with the current artifact and evidence sequence, `note`, `responsible`, `due_at` (integer Unix milliseconds) and optional `due` text.

The room records the owner's account without executing it. The board sends `accept-ops` with the current artifact and candidate SHA, `check_id`, `environment`, `observed` (each 1–500 characters) and `outcome: "passed"`. The event stores a SHA-256 digest of the redacted attestation including the candidate, artifact, fixed check digest, owner and recording time. This detects changes to the recorded account. It cannot prove what ran. Missing, altered or older note-only evidence cannot clear a protected task. Return submitted work for rework or reassess completed work and its dependents before reopening.

### Rework and dependencies

If a submitted grant expires during review, preserve the checkout and inspect all processes before choosing **Reconcile**. This withdraws the submission and releases its grant. The same author can use the original scoped client to **Claim** again. The room checks the clean branch, repository, exact candidate and current authority before issuing a new grant. The comparison still starts at the original base. Submit again and repeat the independent review, fixed checks and operational acceptance. No pass or grant carries forward. If the branch or participant changed, stop and inspect before replacing the assignment.

Each managed run receives a bounded snapshot of the assignment. For reviewed prerequisites it includes pinned inputs and references to the exact revision, artifact, candidate and check receipts. Integrated evidence describes historical work only. It never grants authority to edit. For rework the worker sees both the original comparison base and the current checkout at the returned candidate.

Report a `defect` against the exact artifact with severity, a reproducer, expected behavior and observed behavior. The owner records a separate disposition per finding. **Return for rework** preserves the earlier evidence. The author must claim a fresh grant at the original review location. Work resumes at the reviewed candidate and the next comparison still covers the entire change from the original base.

A protected prerequisite stays pinned through ordinary intermediate tasks. A correction, expired authority or missing evidence can block dependent work, including a provider result already in flight. Late evidence stays in history. Integration records the observed commit. A later correction suspends use of that result without undoing a merge. Inspect and reopen affected tasks, starting with dependents, then accept fresh inputs. The room never rolls back a user's worktree.

Read `hub_task` with `summary: true` for current status. Read full detail before deciding, with `evidence` set to an artifact ID for an older attempt. Follow the returned `before_artifact` and `before_finding` cursors on the same task and evidence for earlier pages. Refresh after any change. Decisions that require `evidence_seq` use the latest task history sequence. Scope changes also require the current grant generation.

### Interrupted Git integration

A process exit or uncertain Git result can leave an integration reservation. Never clear it on a running room. Stop desktop and CLI writers, verify the original processes are gone, inspect the target and every linked checkout, and preserve all work. Resolve outstanding Git operations separately. Leave the reservation intact if any effect is uncertain.

Back up the entire stopped room with its SQLite journal files. Rehearse on a consistent isolated copy. In a SQLite client, inspect `SELECT repo, workspace, started FROM task_integrations`. For one reconciled operation, bind the exact three values from that row in the following transaction.

```sql
BEGIN IMMEDIATE;
DELETE FROM task_integrations
 WHERE repo = :repo AND workspace = :workspace AND started = :started;
SELECT changes();
```

Commit only if exactly one row changed and it was the inspected operation. Otherwise roll back and investigate. Verify that other reservations remain intact. Repeat on the stopped original only after verifying the rehearsal and the backup. Restart a single writer, refresh the review and compare the repository with the recorded base and candidate. If the branch moved, inspect and reopen against the new base. Never manufacture an integration receipt or change the review or grant tables to bypass a check.
