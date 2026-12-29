# Nexus task-boundary heartbeat

Nexus uses a cooperative heartbeat invoked by the GPT agent at startup and task boundaries. It does not rely on a periodic timer or polling loop.

## Agent work cycle

The heartbeat is cooperative and cannot interrupt an in-flight tool call. Keep work units bounded and check the heartbeat between them so pause/stop requests are observed promptly.

Each GPT chat session should:

```text
heartbeat = nexus_heartbeat(sessionId)  # check controls before changing state
if heartbeat.nextAction == "continue":
    set_session_state("working")
while heartbeat.nextAction == "continue":
    handle(heartbeat.messages)
    complete_one_bounded_task()
    update_session_activity_and_task()
    heartbeat = nexus_heartbeat(sessionId, after=heartbeat.cursor)

if heartbeat.nextAction == "pause":
    save_checkpoint()
    set_session_state("paused")
    wait_for_resume_or_reinvocation()  # do not busy-poll
elif heartbeat.nextAction == "stop":
    save_checkpoint()
    acknowledge_stop_to_operator()
    set_session_state("available")
```

Each GPT chat session should:

1. Register or recover its stable Nexus session ID.
2. Call `nexus_heartbeat` before changing session state or selecting new work, including when the session is resumed/re-invoked. Set the state to `working` only after the heartbeat returns `nextAction: continue`.
3. Read `nextAction`: `continue`, `pause`, or `stop`. Do not begin work for `pause` or `stop`; on pause, checkpoint, set the session state to `paused`, and wait for resume/re-invocation rather than spinning on repeated heartbeat calls. After resume, set the state back to `working` before continuing.
4. If `nextAction` is `continue`, complete exactly one bounded task.
5. Update session activity/task, then call `nexus_heartbeat` again, passing the most recent returned `cursor`.
6. Handle returned messages and repeat from step 3 while `nextAction` is `continue`. This is the agent's explicit work loop; it is not a Serena timer.

The heartbeat response includes:
- `heartbeatAt`: time of this check.
- `cursor`: newest delivered message timestamp; pass it as `after` on the next check.
- `messages`: messages delivered since the supplied cursor.
- `shouldContinue`: whether another work task may begin.
- `nextAction`: `continue` when another bounded task may start, `pause` when work must wait for resume, or `stop` when no more tasks may start.
- `stopWork` and `stopRequest`: latched stop state and mode.
- `pauseRequested` and `resumeRequested`: session-scoped pause/resume state.

## Operator stop command

Sending the exact message `mcmd stop work` to a chat (case-insensitive, surrounding whitespace ignored) latches a graceful stop immediately when the operator message is queued.

- Only the addressed session receives the stop request.
- The request is persisted in that session's state.
- The request remains latched even after the message is read or the inbox cursor advances. A pause-state update does not acknowledge or clear a pending stop; it clears only when the agent reports that it has stopped (available, completed, or interrupted).
- The graceful request does not interrupt the task already in progress.
- At the next heartbeat after its current bounded task completes, the agent saves a checkpoint, acknowledges the stop, and does not start another task.
- An urgent `mode: "now"` request is honored at the next safe boundary instead of waiting for the full bounded task to finish.
- An existing urgent `mode: "now"` stop is never downgraded by the graceful chat command.

The Nexus chat UI displays a specific confirmation when this exact command is sent.

## Pause and resume

Pause and resume remain session-scoped. A pause prevents the agent from selecting another task at the next heartbeat. If the agent acknowledges the request by setting its session state to `paused`, that state continues to block work even after the request itself is cleared. A later resume clears the pause request and allows work to continue; the agent should then set its state back to `working`. A stop request takes precedence over pause/resume.

## Implementation boundaries

The heartbeat is implemented by `nexusHeartbeat()` in `src/nexus/store.ts` and exposed as the MCP tool `nexus_heartbeat` through `src/nexus/tools.ts`, `src/tools/schemas.ts`, and `src/server.ts`.

The operator chat UI writes directly through `sendNexusOperatorMessage()`. The exact stop command is latched at send time, so it cannot be lost if a later inbox read advances the cursor.

Nexus routes messages and exposes control state. The heartbeat is invoked by the GPT session at task boundaries. The loop is cooperative: the GPT session must call again after each bounded task. It does not use Serena Timer, a background timer, or a hidden polling process. MC cannot make a dormant GPT conversation think or autonomously re-invoke it. After deploying this build, run `mcmd restart` in Termux, then reconnect the MC integration in existing chats so the updated server instructions and heartbeat response are loaded.

## Shared state safety

The terminal Nexus UI and MCP server run as separate Node.js processes while sharing `~/.myriad-commander/nexus-state.json`. Reads reload the latest persisted state so one process does not keep a stale in-memory snapshot. Mutations use a cross-process lock directory around the read-modify-write cycle, while the existing atomic file replacement protects readers from partial JSON writes. A stale lock older than 30 seconds is recovered; lock acquisition uses bounded exponential backoff and times out after 15 seconds. When message retention prunes history beyond 2,000 messages, unread counters are recalculated from the retained messages.

## Verification

The store tests cover:
- per-session stop isolation;
- exact command matching, case normalization, and surrounding whitespace;
- persistent stop state after the message is read and the cursor advances;
- graceful stop not downgrading urgent stop;
- pause blocking work and resume allowing it;
- normal continuation when no control is pending.

The MCP wrapper test verifies that `nexus_heartbeat` returns the graceful stop decision through its tool result.

## Test isolation and registry hygiene

Every test file that imports `src/nexus/store.ts` (directly or through `src/nexus/tools.ts`) must import `test/helpers/test-home.js` as its first import, before any Nexus module is imported. This creates a disposable `dc-test-home-*` home even when a developer runs the file directly with `node --test`, rather than through the repository test runner. Keep an explicit assertion that `os.homedir()` has the `dc-test-home-` prefix in each Nexus test file; this makes a missing bootstrap fail before a test can write to the real registry. The repository runner also supplies an isolated home, but the test files must remain safe when run independently.

Do not solve stale test data by expiring genuine GPT chat sessions automatically: Nexus sessions are persistent by design. Tests must be isolated at the filesystem boundary. Manual production smoke tests that register a session must remove that temporary record before finishing.
