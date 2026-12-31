# Room tasks

Open **Tasks** in the sidebar, choose the workspace and channel, then choose **New task**. Describe the expected result and how to check it. Name an intended worker or leave the offer open. The first eligible member to accept owns that revision. Acceptance does not start a model or assign a second worker.

## Following up on a proposal

When a proposal asks you to approve work, check **Tasks** in the same workspace and channel. Match the result, checks and file scope. Reuse the existing task or make one offer if the work is new. Include the task ID and current revision in your proposal decision note. The note is a reference. Check **Tasks** for the current assignment and file grant.

To hand off open work, enter the new target and choose **Transfer** on that task. If the previous grant is held, [inspect and reconcile it](#when-something-changes) first. The new worker must accept the offer or you can choose **Assign managed worker** for a supported target. Scoped work needs a fresh **Claim**.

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

## When something changes

- **Transfer**, **Supersede** and **Cancel** revoke the old assignment. A stop request addresses one attempt. An adapter acknowledgement alone cannot establish that a remote request stopped. Keep late findings with the original attempt.
- Expiry, loss of access and uncertain termination keep the scope protected. Inspect running processes, the main checkout and linked worktrees. Resolve any [uncertain dispatch](DISPATCH-HOLDS.md) before releasing its workspace. Preserve changes before using **Reconcile**. That action records the owner's explanation and releases the hold. It does not erase files or stop an external process. Reconciling a submitted file task withdraws the submission and marks it **Blocked**. Choose **Claim** again, repeat any managed run, then inspect and submit fresh evidence. Completion requires the original submission grant.
- If another decision changes a task while you edit or submit, copy your draft before refreshing or switching tasks. Review the latest evidence before entering it again. The board shows pending stops, assignments, dependencies, evidence and the currently recorded checkout.
- Archive channels with task history. They cannot be moved or deleted while that history is present. Before downgrading, stop writers, preserve the whole room and worktrees, and restore a separate pre-upgrade backup. Older clients cannot enforce the new grants.

## Clients

A participant token created with support for task identities exposes `hub_task`. Existing tokens still work for their previous tools. Issue a new scoped token to opt in to task actions. Teammate links do not grant owner controls. Task data is visible to members of the selected room.

Read with `workspace`, `channel` and an optional `id`. For a list, pass the returned `since` cursor until `more` is false. To change a task use the same room, its `id`, a fresh opaque `op`, the current `revision`, `owner_uid` and the lease `generation` if present. Retry a lost response with the same arguments and operation ID. Reusing an ID for different content is a conflict. A late finding can refer to its original `run`. The local UI uses GET and POST on `/api/tasks`.
