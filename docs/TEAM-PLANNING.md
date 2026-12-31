# Compare agents before assigning work

Open **Workflows**, choose **New Workflow** and expand **Plan staffing**. The room owner can compare agents already in the current room. The agents and settings below the panel belong to the workflow builder and stay separate.

Enter acceptance criteria and required checks. For example, ask whether importing a file twice produces the same rows, require an import test, then mark retry as required. Choose **Compare teams**. Lock a role to a handle or narrow the shortlist to compare a different team. Each role needs a distinct agent. A change requires an agent that asks for approval. Review and investigation roles require read-only access.

- **Economy** covers required work with the smallest feasible team.
- **Balanced** also prioritizes high-priority investigations.
- **Quality** tries to cover every requested investigation.
- An exact seat count, mandatory checks, locked roles, a deadline and a spending ceiling constrain all modes. A ceiling excludes unknown prices. If more than eight agents qualify, narrow the shortlist.

The estimates assume cold input and include coordination, a revision and a recheck. They cannot predict provider availability, approval delays, expertise or actual charges. A current plan-wide limit excludes every agent on that account until the reported reset or a fresh reading clears it. A shared Codex login can serialize investigations. Separate accounts may work in parallel within the current memory limit. An unknown login type counts as shared when agents use the same account. Capacity advice also appears during workflow setup and launch.

**Apply to staffing draft** checks the same inputs, agents, access, spend and capacity again. A preview expires after two minutes. Compare again after changes or a disconnect. Applying updates editable notes in this tab only. The notes list the selected agents in order, with investigation waves, estimated cost and time, and any spending ceiling or deadline. Revert swaps the current and previous notes so you can recover edits. Declining leaves the notes alone. No preview reserves capacity, sends a message, creates an agent, starts a run or changes a saved workflow.

To compare agents for an existing task, enter its ID in the same room. The preview follows the task’s assignment, write scope, prerequisite evidence and required checks. A protected task requires its assigned reviewer and current credentials. Its reviewer records a verdict separately. Task investigations require a read-only OpenAI-compatible worker. These workers have unknown prices, so a USD ceiling excludes all task investigations and an individual spending limit excludes that worker. For a task with prerequisites, accept it in Tasks and compare again before planning investigations. Reconcile outstanding attempts in Tasks before assigning more work. Applying a preview never accepts a task or grants write access.

## Send one planned investigation

After applying a comparison for an existing task, choose **Review retry probe in Tasks** (or the corresponding risk). Tasks shows the proposed worker, question, deliverable and stopping guidance. The time box is an estimate. It does not trigger a timeout. Check that the evidence the investigator needs is available. Your editable staffing notes stay in Workflows. **Discard probe draft** returns without sending anything.

Choose **Send read-only probe** and confirm to request one text-only answer. The room can read the question and result in **History & evidence**. Inspect **Attempts** if delivery is uncertain. The server rechecks the plan at submission and before sending. It sends the question, deliverable and stopping guidance with the task’s own criteria. Extra criteria and checks entered in Workflows stay out of the probe. A changed assignment, evidence, worker instance, access or capacity can invalidate it. Compare again for another question, including another investigation in the same wave.

Waves estimate capacity. The deadline estimate excludes time spent confirming probes and comparing again. The draft lists required investigations separately from role locks. Check the evidence and resolve findings before independent review or final checks.

**Required** constrains the comparison only. A probe cannot satisfy an independent verdict or a required check. Review the answer and resolve findings separately in Tasks.
