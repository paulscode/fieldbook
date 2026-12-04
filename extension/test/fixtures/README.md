# Recorded sessions

What the projector's tests read: real sessions of the pinned DeepSeek Harness (0.2.2-rc.5).

## Follow recordings (`*.frames.jsonl`)

Every item one `session/follow` stream delivered, in order: the snapshot, the log's events and the model's stream,
chunk by chunk. Recorded against Outcrop: by Fieldbook's spike in Phase 0, and by the extension's own contract tests.

| File | What it holds | Recorded with |
| --- | --- | --- |
| `network-approval.frames.jsonl` | Thinking on. The model asks to run `curl` outside the sandbox (no network inside it), is allowed once, and answers from what it fetched | the real model, on a test server |
| `edit-thinking-off.frames.jsonl` | Thinking off. Searches, reads and two edits | the real model, on a test server |
| `tool-errors.frames.jsonl` | Thinking on. A failed search and a call with invalid arguments, then the task done | the real model, on a test server, while it switched presets |
| `mode-thinking-cancel.frames.jsonl` | Three turns: an edit refused in "Ask before edits" (`read-only`), thinking switched on, and a turn stopped while its answer was written | Outcrop's dev stack (its fake engine follows `[[call …]]` in a prompt) |
| `joined-mid-answer.frames.jsonl` | A second window follows a session while its answer is written: the snapshot carries the answer so far, and the stream goes on from there | Outcrop's dev stack, by `test/integration/backend.test.ts` with `FIELDBOOK_RECORD_FIXTURES=1` |

Phase 0's were made fit for the repository by a script: the project's folder is `/home/you/project`, the user's name
`you`, the server `YOUR-SERVER.local`, and every time dsh told the model is given in UTC (`withoutTimeZone` in
`test/recordings.ts`; the contract test writes its own so too); the system prompt and the tools' descriptions are replaced by a short note
(the projector never reads them). Streamed pieces were cleaned as the text they make up, then split again into as many
pieces as before, so a name cannot survive split across two of them. Then each was checked for tokens, cookies,
addresses and names. The contract test writes its own with the test project's folder as `/home/you/project`; it runs
against the dev stack, in a throwaway Fieldbook home, so it holds no names, tokens or addresses to begin with.

## dsh's own session logs (`dsh/`)

Copied unchanged from DeepSeek Harness's own test fixtures, at the pinned version (`snapshots/` in its source, tag
`dsh-v0.2.2-rc.5`): `session.v4.jsonl` files, one event per line, normalised by dsh (no sequence numbers or times; ids
like `{{message:1}}`). They are DeepSeek's, under the MIT licence; see `THIRD_PARTY_NOTICES.md` at the root.

| File | From | What it holds |
| --- | --- | --- |
| `cancel-mid-answer.session.v4.jsonl` | `acp/cancel` | A turn cancelled while its answer was written |
| `escalation-rejected.session.v4.jsonl` | `acp/escalation-rejected` | An approval to leave the sandbox, refused |
| `subagent-parent.session.v4.jsonl` | `sdk/subagent-activation-limit` | A session that starts a subagent, and is told when it finishes |
| `subagent-child.session.1.v4.jsonl` | `sdk/subagent-activation-limit` | That subagent's own session |
| `retry.session.v4.jsonl` | `session/empty-response-retry-current` | A request tried again after an empty answer |
| `compaction.session.v4.jsonl` | `sdk/manual-compact` | A conversation summarised to fit |
| `plan-review-approved.session.v4.jsonl` | `web/plan-review` | A plan presented in plan mode, approved: the session leaves plan mode and goes on |
| `plan-review-revised.session.v4.jsonl` | `sdk/plan-review` | A plan sent back with feedback, revised and approved; then another, set aside |

## Every recording there is

`FIELDBOOK_RECORDINGS` (folders, separated by `:`) makes `npm test` also project every recording it finds there
(`test/unit/recordings.test.ts`): Phase 0's whole evaluation and dsh's whole `snapshots/` folder, about 420 sessions.
