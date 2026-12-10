# Agent controls

The foundation-04 controls use the existing Node-owned `record.db` and
Go-owned `hooks.db`. There is no schema migration or third database.

## Commands and precedence

| Scope | Off | Undo | Effect |
| --- | --- | --- | --- |
| Current agent session | Type exactly `mex pause` in the agent chat, or run `mex pause [--session id]` in a terminal | Type exactly `mex resume`, or run `mex resume [--session id]` | Holds MEX delivery, capture and hook-triggered index/background work for that session |
| Registered checkout | `mex off`, optionally `--for 2h` | `mex on`, or expiry | Holds that checkout's hook work; does not alter shared rule files |
| Everywhere | `mex off --all` | `mex on --all` | Holds hook work and automatic background batches |
| Current terminal | `MEX_OFF=1` | Unset the variable | Native/Node hooks exit before reading stdin or resolving storage; no automatic background start |
| Capture in this project | `mex capture off` | `mex capture on` | Holds capture without disabling delivery or index maintenance |
| Capture everywhere | `mex capture off --all` | `mex capture on --all` | Overrides project capture-on choices |

Repo and global commands accept `--json` and report the saved choice. An on or
resume action changes only its own scope. A broader off remains in effect;
the confirmation says so. Existing shared rule files can still be loaded by
the agent independently. MEX never changes another hook's settings.

The typed confirmations are one person line each: `MEX · Paused for this
session · type mex resume to turn MEX back on`, `MEX · Resumed for this
session · type mex what to see more`. When a repo or global off still holds,
the line says so and ends with the command that clears it (`run mex on in a
terminal` or `run mex on --all in a terminal`).

Every person line ends in a next step that says where to type it. `mex what`,
`mex pause`, `mex resume` and `mex note` are answered inside the agent, so the
step says "type"; every other command runs in a terminal (`run mex doctor in a
terminal`). One helper words the step (`record.NextStep`); when a row would
pass 120 bytes, the title is shortened, never the step.

### Pausing from a terminal

`mex pause` and `mex resume` in a terminal write through the same Go record
call as the typed controls (`sessions.paused` plus the `hook-paused` marker),
through `mex-hook --session-pause` with `{"cwd","session","paused"}` on
stdin. Without `--session`, they pick from this checkout's sessions in the
hooks record and the heartbeat files:

- `mex pause` acts on the most recently active session that hasn't ended
  and whose hooks ran in the last 24 hours. If that one is already paused,
  it says so and changes nothing.
- `mex resume` acts on the most recently paused session. A paused session's
  hooks stop running, so its heartbeat goes quiet; it is found by its pause.

Both name the agent, the session and when it was last active. With no session
to act on, an unregistered folder, or a write that fails, they say so, change
nothing and exit 1. `--json` prints `ok`, `action`, `session`, `agent`,
`lastSeen`, `changed`, `paused`, `repoOff`, `globalOff` and `message`.
Agents whose hooks can't consume a typed prompt (Copilot, Devin, Kiro,
OpenCode) have only this terminal control.

Durations are positive numbers followed by `m`, `h` or `d` (for example `30m`,
`2h`, `0.5d`). A malformed duration is rejected before opening storage.
Timed off uses an absolute UTC deadline; expiry is evaluated on reads and
does not need a running timer or background process. Global off has an explicit
undo and does not accept `--for`.

Automatic project jobs require an on registered checkout (including an expired
timed off). Another on clone/worktree permits shared project work. Global off holds
machine jobs as well. A batch already in flight finishes and checkpoints;
the next automatic batch is held. Explicit `mex jobs run` remains available.
Capture-off does not disable usage accounting or automatic jobs.

## Consuming a session control

Hook contract version 1 adds optional `Reply.consume_prompt` (default false)
and `KindSupport.ConsumePrompt`. Only prompt events support it. Both current
profiles render it as exit-zero JSON:

```json
{"decision":"block","reason":"MEX · Paused for this session · type mex resume to turn MEX back on"}
```

The reason is a confirmation for the person: every host shows it and the
consumed prompt never reaches the model. No model context is attached.
Tool/stop deny semantics are unchanged. `mex pause`, `mex resume` and
`mex what` all match the same way: the whole prompt, ignoring case and the
spaces or newline around it (the Codex app and Codex in VS Code end a typed
line with a newline). Longer requests, quoted commands and subagent prompts
are passed through. The handler requires
a nonempty session ID and a successful durable state/mirror write before
consuming a prompt. Failure allows the agent to continue normally.

Claude Code in VS Code puts one `<browser_instruction>…</browser_instruction>`
block of its own (about 4 KB) before the first prompt of a session. The
Claude Code adapter removes that one block when it reads the prompt, and only
when it is closed within 16 KiB at the very start. Every reader of the prompt
then sees what the person typed: session controls, `mex what`, `mex note:`,
the rule quote, ranking and capture. Any other text, a second block, or an
unclosed or oversized block is left as it came, so it is never a control.

Claude Code also writes some prompts itself and sends them like the person's.
The adapter marks these not typed, by how the prompt starts: it is the host's or
an agent's text, so it is never quoted back as what the person said, never a
control, never a prompt moment, and capture records it as pasted. The shapes,
taken from real sessions' prompts:

- a background task's result: a `<task-notification>` block naming the task;
- a subagent's hand-back, or another session's message: an `<agent-message>`
  or `<cross-session-message>` block, its opening tag alone on the first line.
  The transcript puts the line `Another Claude session sent a message:` before
  it, but the prompt the hook gets (2.1.340) starts at the block, so both forms
  count;
- `[Cross-session idle notice]` with the host's "This is an automated notice";
- the turn that resumes work after a usage limit resets ("Your … usage limit
  has reset. Continue the task you were working on when the limit was reached").

Only the start of the prompt is checked, so a person who quotes one of these
mid-prompt is still the person speaking. Codex's own injected text (its
environment and instruction blocks, and the prompt a Stop hook continues with)
never reaches its prompt hook: a probe saw no UserPromptSubmit for a Stop
continuation. No subagent hand-back prompt is known for Codex.

The Codex app starts a hidden thread of its own when a project opens: it asks
the model for suggestions, and runs a full turn with tools and every hook. Its
events have no `transcript_path` and `permission_mode` `bypassPermissions`;
every thread a person starts, on any surface, has a transcript path. The Codex
adapter skips every event with both marks: an empty reply, and nothing
recorded (no session, journal, brief or send-back). Only the anonymous hook
call count sees it. Should that thread ever get a rollout, its prompt (it
starts `# Overview` then `Generate 0 to 3 hyperpersonalized suggestions`) is
still marked not typed.

Both current agent payloads omit typed/pasted provenance. The adapters mark
prompts typed, so an exact pasted control is indistinguishable from an exact
typed control. JSON fixtures and separate-process tests prove MEX's behavior;
interactive interception remains part of OSS-61, not a claim from these tests.
References: [Codex hooks](https://learn.chatgpt.com/docs/hooks#userpromptsubmit)
and [Claude Code hooks](https://code.claude.com/docs/en/hooks#userpromptsubmit-decision-control).

## Storage and mirrors

Node settings use scope `global`, keys `enabled` and `capture.enabled`, with
literal `true`/`false` values. Project capture uses the registered project ID
as scope and `capture.enabled`. Checkout off uses the existing
`checkouts.state/off_until` fields and hook checkout mirror.

| File | Writer | Shape |
| --- | --- | --- |
| `<MEX home>/controls.json` | Node, from settings | `{"version":1,"off":false,"capture":true}` |
| `<record directory>/hook-capture/<project-id>.json` | Node, from project capture setting | `{"version":1,"enabled":false}` |
| `<record directory>/hook-paused/<key>` | Go, with `sessions.paused` | Empty marker while paused; key is the 24-hex short hash of `agent + NUL + session_id` |

New global/capture mirrors are bounded to 4 KiB, replaced atomically, and reject
redirected paths and linked/nonregular leaves. Hook reads are bounded too.
Absent optional mirrors preserve the existing on/capture-on defaults; invalid
global controls disable MEX work, and invalid capture controls disable capture.
Only capture consumers read project capture mirrors, keeping those reads off
ordinary tool hooks. The current diagnostic payload recorder obeys the capture
gate; later journal capture must use the same gate. No journal producer is
added by this slice.

The Node writer lock covers checkout reads and mirror publication, including
ordinary registration, so stale registration snapshots cannot undo an off
command. Explicit commands report publication errors. Node writer opens repair
settings mirrors from committed rows; read-only opens never repair.

Session control writes serialize in one Go transaction. The pause marker is
published before commit; publication/commit failure restores the previous
marker where possible and rolls back the database. A process crash in that
small interval can conservatively leave a session paused until `mex resume`.
The marker survives hook processes and same-ID session resumes/compaction.
A different session ID starts unpaused. Existing sessions retain their agent
ownership, checkout and start timestamp. Ordinary tool hooks read the marker
instead of opening SQLite for session policy.

The inherited Node fallback remains empty-response only: it has no Go-owned
session writer or delivery engine. Native package publication/wiring remains
release work. These controls neither start a model nor spend plan allowance.
