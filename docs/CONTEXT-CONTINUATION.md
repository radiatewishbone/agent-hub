# Continuing a room conversation

Open the managed agent's context meter in the composer. On narrow screens,
open composer options first. The meter reports the latest input separately
from the turn's peak and total billed input. Only the owner can inspect
continuation sources and change the policy.

## Before changing policy or restarting

A restart carries applicable instructions, decisions, corrections and pins.
Ordinary agent replies can drop out even while they remain visible in chat.
The short brief includes at most six recent optional messages. Earlier
thresholds can leave a finding behind sooner.

Pin a reply with an essential finding in this room, then reopen the meter
and check its numbered source for the intended agent before applying a
policy or restarting. A pin can itself require a restart. Visibility and
recipient restrictions still apply, and required evidence must fit.

## When the next request stops

1. Check the run and its original message. Resolve any [dispatch hold](DISPATCH-HOLDS.md)
   before retrying. A stopped restart never authorizes a second provider call.
2. Open the meter. Verify the agent, room, model and capacity. An edit, pin,
   deletion or decision can make the previous provider conversation stale.
   Open numbered sources to read the originals. Check current restrictions,
   decisions, corrections and outstanding work.
3. If capacity is unknown, estimated or for another model, stop. A restart
   needs an existing provider reading or supported configured limit for the
   current model. The meter cannot obtain one by probing the provider.
   Shorter text, another policy and repeated attempts cannot establish a
   window. To [start over](#starting-over), first check prior work and gather
   the requirements and findings you will need to restate.
4. If the short brief overflows, inspect the required history. When necessary,
   mark only eligible whole instructions as obsolete or superseded by a later
   instruction. Preserve the first goal, latest decision, pins, corrections
   and thread dependencies. Preview the selection and verify the originals
   before confirming. Opening a source in chat preserves choices for unchanged
   evidence in the same page. Preview and confirm again after returning.
   Cancel the plan if anything is unclear. Changes to the
   sources, claims, membership or session can invalidate the review.
5. A confirmed plan lasts ten minutes. Send a separate owner request in the
   same room. Preview, confirmation, cancellation and index controls send
   nothing. A stopped request remains in history. Recheck its effects before
   deciding whether to retry it.

**Restart session** explicitly closes the old session and saves a private
marker. Its stored window is checked again at use. The marker cannot resume
the provider thread. An automatic restart keeps the prior saved session
until a successful replacement. A failed preparation or provider result
does not consume the marker. A rename moves the marker with the room.
Deleting a room or resetting its session clears the marker. Resetting all
sessions for an agent clears all of that agent’s pending restarts.

A reconstructed prompt omits requests for other recipients, waiting turns,
cancelled requests and failed turns. A change made only in the queue has no
saved replacement text. Once dispatched successfully, that change blocks
reconstruction from the obsolete room message. Required text uploads must be
complete and still match the stored record when one exists. A historical path
alone cannot prove what a file contained. A missing current file also stops
the restart.

## Corrections after completed work

Editing a message does not wake the recipient or undo completed work.
A new directed post can reach the room but still stop before dispatch.
If the run says **No visible human goal**, the owner should check prior
work and open the context meter. An agent correction cannot supply the
missing goal. Check that the reply source applies to the recipient and
that capacity is trusted. Send a new human request with the current goal,
constraints and correction once those checks pass. If reconstruction
is impossible, review the risks below before starting over.

## Starting over

If the required evidence cannot be recovered, check the original work first.
To start over, use `/new @handle` with the actual handle, then send a new request
with **all** applicable requirements and essential findings. Nothing retries
automatically. This discards session continuity and can
lose constraints. Ordinary room pins and recent chat may still appear. Later
restarts check room history again. Use a new room for separate history.

## Limits and controls

By default the runner prepares references at 78% and plans a fresh session
at 92% or the configured limit. The percentage uses unrounded counts. An
estimated window alone never triggers a restart. Changes to room history
can still require a restart, which needs trusted capacity. If the prior goal
was deleted, a new human request can provide the goal.
Optional 32k, 64k, 96k and adaptive policies apply to one agent and room
until server restart. Adaptive estimates use comparable growth and cache
readings. They cannot authorize capacity. A fresh thread or provider
compaction breaks the comparison. The next estimate requires two increasing
positive readings on separate turns of the same history, model, measurement
kind and window. After compaction the live and saved meter report unknown
occupancy (`contextUsed: null`) until a new reading arrives. A measured zero
remains zero. The run keeps its peak and billed usage.
Choose **Default** to revert. **Discard index** removes prepared references
without changing chat history or a confirmed plan.

The short brief is bounded to 6,000 characters. Exact reconstruction allows
24,576 UTF-8 bytes of required history, at most 64 retained sources, 128
review candidates and 16 active leases. It omits optional chatter. The final
serialized prompt, system instructions and options must fit the smaller of
32,768 bytes and the trusted token window minus 8,192, counting one token per
byte for admission. This is a conservative local limit. Missing, clipped or
redacted required material and images with unknown cost stop the restart.

Before a downgrade, stop all writers, cancel plans, reconcile outstanding
work and make a consistent backup of the room. Old versions do not enforce
these checks. Keep a pre-upgrade backup and avoid mixed writers.
