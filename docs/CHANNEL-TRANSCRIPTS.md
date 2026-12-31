# Export a channel transcript

In **Rooms**, open **⋯ → Export transcript…** beside a room. Choose Markdown to read the conversation or JSON to process it. Both formats include the entire visible history in message order across all participants, even when the room is filtered. The macOS desktop app saves the file in Downloads.

Each download uses a snapshot taken when the export begins. Deleted messages, other channels (including sub-threads), private provider sessions and workspace records are excluded. Attachment references contain no file contents. Tool activity and command output are optional and available to the room owner. Review any output for sensitive information before sharing.

The authenticated endpoint `GET /api/transcript?channel=general&format=json` returns `agent-hub/channel-transcript/v1`. The file records the workspace, channel, export time, selected options, counts, participants and messages. Each message has its original `seq`, `sender`, `type` and `body`, plus the provider and model when recorded. A reply to an omitted message has `reply_unavailable` instead of a parent ID. Sequence gaps are normal.

Use `format=md` for Markdown or `format=preview` for counts. Set individual options to `0` or `1`. The defaults are `timestamps=1`, `replies=1`, `system=1`, `attachments=1`, `runs=1`, `tools=0` and `usage=0`. Only stored tool activity and token usage can be exported.

## Queue and run timings

With timestamps and `runs` enabled, JSON includes a `runs` list and `run_coverage` counts when the database has timing records. Markdown gives the count. Run numbers are local to this export. Only runs with a visible request and a visible reply, if one exists, are included. Turn off reply references to omit request and reply sequence numbers.

Admission records when work entered the queue. Preparation can end before a request reaches an adapter. `dispatched_at` records the handoff to the adapter, and `first_response_at` records the first observed response event. A follow-up read by an existing turn has `start: "joined"` and shares its reply. Missing times are unknown.

Wait intervals describe what the hub observed. The first interval covers time before the first observation. The final interval can say that further changes were not recorded. A holder may be another numbered run, or unavailable because it belongs to other work. Exported approval records show times and outcomes only.

## Privacy

Credential redaction is on by default for both formats. The exporter checks the selected text fields locally, including message subjects, attachment names and any included tool output. It recognises common API keys, tokens, authentication headers, password assignments, private keys and text wrapped in `<private>…</private>`. It leaves the original room data unchanged.

| Option | Default | Effect |
| --- | --- | --- |
| `redact` | 1 | Mask recognised credentials and private blocks. Turning this off can expose secrets. |
| `anonymise` | 0 | Replace sender IDs and matching @mentions with numbered aliases. Use a generic download filename. |
| `paths` | 0 | Mask common local paths on macOS, Linux and Windows. Quote paths containing spaces. |
| `emails` | 0 | Mask recognised email addresses. |

The filters work independently. Review the file before sharing. Unrecognised credentials, secrets split between messages, names in prose and identifying workspace or channel names can remain. An alias only hides the participant handle.

The JSON `redaction` object and Markdown report appear after the messages. They record the policy, options and replacement counts. Counts refer to occurrences, including repeated values. A marker such as `[REDACTED:API_KEY:a81f293c]` uses a short HMAC-SHA256 fingerprint with a fresh random key per download. The key stays in memory and is never exported.

## Check completeness

The JSON file is one object. Each message occupies one line in the `messages` array, including when its text contains line breaks. Compare the length of that array with `message_count`. Markdown uses fenced blocks so pasted code, headings and links remain literal.

To exercise a download over 50 MiB with concurrent edits, run the following test from the checkout.

```sh
AGENT_HUB_LARGE_TRANSCRIPT=1 node --no-warnings --test --test-name-pattern=transcript test/channel-subthreads.test.mjs
```
