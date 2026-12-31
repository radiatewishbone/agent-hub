# Recovering an interrupted dispatch

Check **Performance** before retrying a request. Record the run and agent IDs.
A lost response can mean the provider has already started the work.

- **Stop unconfirmed** keeps the agent, its applicable provider capacity and
  known workspace reserved. A missing dispatch timestamp alone cannot tell
  you whether the request reached the provider.
- **Workspace held** means the provider slot is free but a tool may still be
  using the folder or shared Git directory. Other folders can keep working.
- **Incomplete workspace record** means the reservation cannot establish all
  affected paths. The room blocks workspace reuse across providers. Inspect
  the original database row and all possible working folders, including
  extra directories. Do not replace missing information with an empty list.

Codex agents sharing a sign-in folder take turns even through a folder alias
or an explicit default path. New default reservations protect both the
current default and a digest of the original folder if the alias changes.
Older plain `default` records identify only the current default. Check the
original sign-in location before moving such a room or changing its aliases.
A legacy account hash that cannot be matched
reserves all serialized Codex logins until offline reconciliation.

If settings, the sign-in folder or the working directory change while the
runner prepares a request, the runner can stop it before dispatch. Review
the new settings and send a fresh request.

Some older Claude streams omit message or result IDs. The room checks the
current stream and retires the process after an untagged result. It keeps a
digest to flag repeated results supported only by anonymous counts. A real
repeat can therefore need investigation. The provider cannot establish
exactly-once delivery from identical untagged reports. Check the transcript
and working files before sending another request.

While the original server runs, allow time for a matching result or confirmed
exit. On POSIX, the server can also watch the original child process group.
This cannot account for independently detached tools. On Windows the group
check cannot establish exit. A successful per-turn result with a normal
zero-code close releases the reservation there. An interrupted process,
missing close or abnormal exit can still require offline inspection.
A restarted server never infers termination from
an old process ID. Restarting, removing the agent or changing accounts does
not reconcile outstanding work.

## Offline reconciliation by the room owner

1. Stop all writers to this room, including desktop and CLI instances. Verify
   the original provider and its tools are finished. Check running jobs and
   external effects, the checkout, linked worktrees and shared Git state.
   Preserve any unfinished edits. If any result is uncertain, leave the hold.
2. Back up the stopped room including SQLite WAL files. Use SQLite's backup
   facility for a consistent database copy. Rehearse on that isolated copy
   before touching the original. Keep paths and account tags local.
3. Inspect the runner database with the current schema. Identify **one**
   reconciled run and record the exact returned values, including nulls.
   An older writer can leave just the four primary fields.

   ```sql
   SELECT run, agent, provider, folder, resources, effects, account
   FROM runner_open_turns
   LEFT JOIN runner_effects USING(run)
   LEFT JOIN runner_turn_accounts USING(run);
   ```

4. With a SQLite client that supports bound parameters, bind all seven values
   from that row. Start a transaction and remove only the reviewed reservation.

   ```sql
   BEGIN IMMEDIATE;
   DELETE FROM runner_open_turns
   WHERE run = :run AND agent = :agent AND provider = :provider AND folder = :folder
     AND (SELECT resources FROM runner_effects WHERE run = :run) IS :resources
     AND (SELECT effects FROM runner_effects WHERE run = :run) IS :effects
     AND (SELECT account FROM runner_turn_accounts WHERE run = :run) IS :account;
   SELECT changes();
   SELECT count(*) FROM runner_effects WHERE run = :run;
   SELECT count(*) FROM runner_turn_accounts WHERE run = :run;
   PRAGMA integrity_check;
   ```

5. Expect one change, two zero counts and `ok`. Rerun the inspection query
   and verify every other row is unchanged. On any discrepancy use `ROLLBACK`.
   Otherwise use `COMMIT`. Keep the backup until the owner verifies the room.
6. Restart one writer. Check the remaining holds and history. Decide separately
   whether the work needs a new request. Releasing a hold does not resend it.

Before rolling back to an older binary, reconcile all holds and take another
stopped backup. The four-column insert format remains compatible, but earlier
versions may ignore reservations. Never run mixed writers on the same room.
