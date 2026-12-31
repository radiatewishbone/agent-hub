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
