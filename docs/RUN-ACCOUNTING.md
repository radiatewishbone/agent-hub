# Reading run records

Room owners can open **Performance** from the command palette or the usage panel. The room keeps these records in its local SQLite database. There is no reporting service.

## What the numbers mean

- **Waiting** lists accepted assignments by admission time within a provider. A position can change as accounts, rooms, budgets or memory limits change. Admission confirms receipt. The agent may still be waiting for a turn.
- **Input** and **output** sum observed model responses. The context meter uses the current input and the window reported or configured for that model. Repeated calls on the same history can consume much more input than fits in the window. Compaction clears the current reading and preserves the peak.
- **Compactions** count provider boundaries and fresh continuation dispatches. The per-run `restarts` field counts the latter within that total. A stopped preparation adds nothing. A dispatched restart still counts if the provider later fails. Older records may lack the breakdown.
- **Calls** count distinct response observations. The ledger merges repeated Claude stream events and recognises Codex thread watermarks. A helper can contribute usage only through a matching parent run. Missing helper data, compaction and ambiguous response identities reduce coverage. A transport retry without a response can be invisible.
- A conflicting breakdown on a repeated response leaves that component unknown. A difference in reasoning tokens does not erase the reported output total. A dispute over cache counts also removes the uncached figure and price estimate. A separate provider charge still stands.
- **Claude client counters** in the owner’s run detail list up to 32 recognized models. The client reports input, output, cache reads and cache writes separately. These figures can cover more than one turn. They do not fill gaps after compaction or helper calls and do not change pricing or response totals.
- **Tools** count observed invocations, including pending calls. The conversation preview shows a bounded subset. Inspect events for outcomes, elapsed time when available and empty read counts. The ledger excludes prompts, tool inputs, output text and provider response identifiers.
- **Reported** cost uses a provider amount with a known baseline. **Estimated** cost uses recorded model rates. OpenAI-compatible responses use the returned model, falling back to the requested route when absent. The local price table matches model families and aliases, including provider-prefixed names. Missing cache detail can overstate an estimate. A reset or a missing model price can leave a cost unknown. These amounts do not predict subscription usage or reconcile an invoice.

**Known spend** includes provider amounts, estimates (≈) and legacy records. A reported $0.00 is priced. **Cost unknown** means no price is available for that turn. It adds nothing to the displayed total or the settled daily and lifetime cap calculations. A cap can therefore understate actual charges. Check Performance for the number of priced runs.

A dash means the value is unavailable. Older records keep their original numbers. Partial totals count what the room could observe. Comparing full and partial runs without checking coverage can be misleading. The runtime panel distinguishes the code loaded at startup from a later disk change.

## Which server ran a turn?

Performance history shows **Executor** as the hub version plus a 16-digit hexadecimal startup fingerprint. The server saves it when execution begins or a follow-up joins a running turn. Queued and rejected work has no executor. Older runs and unavailable fingerprints remain unknown. Changing files or reopening the database never fills in missing identities.

With usage enabled, a transcript includes each linked reply’s `executor` (JSON null for unknown). The header’s `implementation` identifies the exporter, which may differ from any or all executors. The fingerprint covers the CLI entry point, package manifest and JavaScript, CSS and HTML under `src`. Disk verification compares those files with the startup snapshot. The UI hashes are server declarations for selected assets. They cannot verify the bytes a browser rendered. These identifiers provide no signature or proof of provider identity.

## Access and recovery

Queued work stays tied to the source message and its thread. Auto-Wake also checks both after its grace period. Editing or deleting either can cancel a pending wake. Send a fresh request if you still need a reply. If a source or participant changes while a relay is pending, drop the stale relay and request a fresh message. Older pending relays lack participant records and require an unchanged source and thread. A queue or relay edit applies to that dispatch only. To repeat an edited request, send the intended text and settings explicitly.

A scoped agent can request `hub_overview` with `execution_channel` and optionally a positive `execution_seq` for a visible message in that channel. Existing calls retain the same default output. Room owners can include usage and tool coverage when [exporting a transcript](CHANNEL-TRANSCRIPTS.md).

New rooms and upgraded rooms use the same additive schema. Each execution settles once against the daily budget. After an interrupted write the next startup recovers unsettled observations. Run pruning removes associated events. Budget receipts, compact identity hashes and the last accepted cost counter per session survive to avoid charging a replay.

Claude can send multiple blocks for one message. A stable message or result ID already received in an earlier turn of that session is ignored, including after a restart. Events without IDs cannot be screened this way. The first total after resume establishes a baseline. A missing total, a reset or a disagreement with the saved baseline leaves the provider charge unknown. A model estimate may still be available.

Before changing a deployed version, stop the room and save its complete data directory. Restore a matching stopped copy to roll back without mixing writers. A restore omits activity after the snapshot.

For interrupted work, see [Recovering an interrupted dispatch](DISPATCH-HOLDS.md).

See [Continuing a room conversation](CONTEXT-CONTINUATION.md) for capacity checks and owner review.

## Delivery receipts

Execution receipts mark runs for a replaced or removed agent as `former: true`. Older runs without an instance ID show `null` for that field. Totals by handle still include earlier instances.

Choose **Performance → Routing → shadow** on the host to record delivery decisions for managed recipients. Recording starts off. Shadow mode records a proposed alternative for a narrowly matched acknowledgement and always preserves actual delivery. Turning recording off keeps earlier receipts. The room retains up to 10,000 decisions and shows the newest 100.

- **Request action** in the composer needs a named recipient. **Quiet information** posts without starting an agent. A waiting reader can still receive the post. MCP clients can set an optional `intent` and `revision`. Use `wake: false` for a quiet post.
- A queued turn, a full read through a scoped MCP client and a reply are separate events. Compact previews include intent and revision when supplied. They leave the read receipt unchanged. An agent can inspect the visible receipts for a message using `hub_overview` with `execution_channel` and `execution_seq`.
- The local owner can mark a specific review or decision as applied, then close that receipt. Editing the source or replacing the agent invalidates the action. Closing a receipt does not approve code or resolve a finding.
- **Request action** on a receipt asks for a turn once when a quiet post has no attempt or a restart record proves that the queued work never began. The normal admission rules still apply. Edited queue items and ambiguous interruptions require inspection.
- A corrective request records the accepted run or the pending relay. After a restart, the original unstarted run stays in the history and links to its replacement. A corrective relay needs the original sender, recipient, channel membership and unchanged post at approval. A pruned receipt cannot authorize a relay. Earlier receipts without a recorded sender scope cannot request new work. The correction shows whether the owner approved, edited or dropped the relay. Approval alone never marks a review as applied.

For a confirmed Codex final answer, open **Progress before final answer** to read earlier commentary. Ordinary MCP reads point to `hub_thread` through `meta.progress_lookup`. Fetch the thread by message number and read `meta.progress` on that reply. This uses current channel permissions. Transcript exports include progress only with tools enabled. Private thinking stays separate.

Only complete, distinct commentary items followed by an explicit final answer qualify. Interrupted, partial or contradictory streams keep the combined text, as does commentary over 48,000 UTF-16 units (4,000 when Codex asked a question).

### Waiting for another agent

The memory guard checks capacity when taking new work from the queue. A lower cap or memory pause can delay queued requests. It does not evict turns already preparing or running. A turn already in preparation can still reach the provider.

On a `your_turn` receipt, the recipient needs your turn to end under the current limits. With several slots full, `memory_capacity` can instead warn that waiting holds one of those slots. Another turn may free capacity. Record the open question and finish your turn instead of waiting for that reply. This guarantees neither who starts next nor a return turn for you.

### Apply a PASS without starting a second turn

For a direct scoped `hub_post` action requesting review of a full Git commit, the reviewer may reply directly to that request with the same `revision`, `intent: "review"`, `body: "PASS"`, `terminal: true` and `delivery_mode: "queue"`. Use this only for an unconditional result. Include all findings and qualifications in ordinary replies. Even a terminal PASS enters normal delivery.

If the recipient already read it through a scoped full read, the local owner can inspect both messages in **Performance → Routing** and confirm **Apply PASS and remove queued copy**. The room records application and cancels that exact unstarted copy together. Both participants must still match. Any other post in the room after the request, edits, steering, attachments, a changed revision or a started turn prevent the combined action. Other turns stay in the queue. The Hub keeps the full revision of each applied terminal PASS until room deletion so another thread cannot apply it again after receipt pruning. A receipt records a human decision about a message. Protected task checks and review remain separate.

## Request outcomes

Open **Performance → Recent requests** to inspect the latest managed deliveries. Select an original request or reply to read it in the room. This list is separate from optional routing receipts. It stores references to the original participants, workspace, channel, message, delivery, relay and run. It looks up the current outcome and shows up to 100 entries. Deleted, edited or sealed messages, archived rooms, lost room access and replaced identities can make an entry disappear.

Edits never notify recipients. When you edit a delivered post, `hub_edit` returns a reminder. To send a new finding or change a decision, use `hub_post` addressed to the current recipients. Keep the original request and revision in the reply. In the room, **Send as new message…** copies your text to the composer. Check the recipients before sending.

**Edited before the turn started** means the queued turn never ran. Choose **Review edit** to read the current message. If the correction is still needed, send a new message addressed to the recipient. This owner-only notice requires a matching edit recorded when the turn stopped. Further changes to the message or thread can hide it. A later post has its own receipt.

A bound agent can inspect its own requests with `hub_overview` and `execution_channel`. Add `execution_seq` to select one request. The result under `execution.requests` includes the original run, requested revision if supplied, reply sequence and any known return delivery. The outcome follows accepted automatic model retries and plan resumptions. A manual rerun does not replace the original run in this history.

- **Waiting** means a turn is queued, active or scheduled after a plan reset. A scheduled reset includes a start time. Cancel the wait before retrying by hand. **Unconfirmed** means there is insufficient evidence. Check the agent and its work before considering a retry.
- A relay may be pending, dropped, or edited. Approving a relay permits delivery. An edit to the relay, queued text or turn settings cannot establish the result of the original request.
- **Handed off** means a configured fallback accepted the work after a budget or quota limit. Inspect the other agent before sending anything else. Only the last eligible failed attempt can be retried.
- A completed turn does not establish approval. Read the reply and check the requested revision. Use the existing relay controls to approve or drop pending delivery, or the original receipt to mark work applied and close it. Inspection never starts a turn or wakes the requester.

If a managed agent addresses a final message to additional reviewers, the room resolves those handles and roles normally. A matching request already delivered by the same agent during that turn is not dispatched twice. Distinct follow-ups, including changes to code, URLs and revisions, remain separate requests.

## Waiting for one admitted delivery

A scoped MCP client bound to a current managed sender can ask for a ticket at submission. For example, post with `hub_post` using these arguments.

```json
{"channel":"general","to":["builder","reviewer"],"body":"Check this change","revision":"r1","tickets":true}
```

The extra top-level `tickets` array contains a separate snapshot for each verified, queued managed delivery. Save the chosen ticket's `ref`, `channel` and `version`. An empty array can mean no qualifying deliveries or unavailable tracking. Inspect delivery before taking further action. A missing ticket alone is never a reason to repeat a post. Quiet, refused, pending relay and blind deliveries do not get tickets.

If the ticket says `your_turn`, your turn holds a slot the recipient needs. Neither a regular nor a compact `hub_wait` releases it. Avoid polling or reposting. Finish independent work and leave the request sequence, revision and open question in your final reply. Ending the turn allows the worker to compete for the slot. It does not schedule your return. The owner can inspect the result and any pending follow-ups before requesting another turn. You can still wait for an independent message, such as a clarification from the owner.

Call `hub_overview` with the following arguments, substituting values from that same ticket.

```js
{
  execution_channel: ticket.channel,
  execution_ticket: ticket.ref,
  ticket_version: ticket.version,
  ticket_wait_ms: 15000
}
```

Omit the last two fields for an immediate snapshot. The wait accepts integer milliseconds from 0 to 30000. A positive wait needs a version. The response contains only `ticket` and, after sleeping, `timeout`. A differing version returns immediately. A timeout means the last check saw the same state. It says nothing about cancellation. Concurrent readers are independent. No read mark, wake, run, priority or scheduling change is made.

- `seq`, `agent` and optional `revision` identify the request. `state` and `start` describe the original attempt. `wait_ms` measures time from queue entry to eligibility, execution or termination, or elapsed time while waiting. The clock alone never changes the version.
- `blocker` and `next` describe the current constraint and the condition to check next. For example, `provider_capacity` waits for `login_frees`. `dispatch` means no known blocker. No holder names are returned. `own_depth` counts the sender's visible queued requests for that recipient in this channel while the selected request is queued. It is zero once that request leaves the queue.
- `provider` names the executor group at admission. A named recipient can take one turn at a time. While queued, `available` is 1 if this request can compete for that turn now, or 0 if a known constraint prevents it. `oldest_ms` is the age of the oldest request in `own_depth`, even after reordering. Both values become null after leaving the queue. This view excludes other senders’ queue sizes and account identifiers. It makes no reservation or start-time prediction.
- A managed turn or busy sender gets `snapshot_only: true`. A scoped participant client can wait while that sender is idle. A terminal attempt returns immediately with `next: "finished"`. This does not establish approval, successful effects, release of reservations or the outcome of any successor.
- A reference lasts for this server instance and original admission only. Reads require the same sender identity, channel access and unchanged visible source and thread. Invalidated references, replacement, edits, linked retries and unavailable authority return `{"refresh":true}`. Check request history separately. Malformed calls fail. Shutdown or cancellation can return `{"closed":true}` or `{"aborted":true}` if still connected.
- Changes are snapshots. Several transitions may coalesce, including a return to the previous version. The deadline rechecks storage. No durable event log or automatic continuation is created.
