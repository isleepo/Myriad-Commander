# MC Auto Tester

**Status:** Implemented in the MC source tree; automated verification pending.

Auto Tester is an MC-native background capability for the coding assistant. It is not part of Nexus and does not use agent sessions, heartbeat loops, or a separate chat coordinator.

## Controls

- `autotester_start`: watch one project. Required `root` is the project directory. Optional `debounceMs` defaults to 900 ms. Optional `command` is an executable and argument array; when omitted, MC chooses `npm run test:changed` (preferred) or `npm test` for Node projects, `python3 -m pytest -q` for pytest projects, `cargo test` for Rust, or `go test ./...` for Go.
- `autotester_status`: return the active project, watcher count, queued changed files, current run and latest result.
- `autotester_results`: return up to 20 recent runs, newest first, including changed files, command, exit status, duration, and bounded output.
- `autotester_stop`: close watchers, discard queued changes and terminate the active test command (SIGTERM, then SIGKILL if it does not exit). The stop call waits briefly for shutdown.

Only one project can be watched at a time. Starting the same project twice is idempotent; starting a different project requires stopping the current watcher first.

## Behavior

- Uses native filesystem watchers, recursively registering directories. It does not poll.
- Linux/Android watchers are installed per directory because recursive `fs.watch` is not portable there.
- Source/config events are debounced and coalesced.
- Only one test command runs at a time. Changes during a run are queued for one follow-up run.
- Generated/dependency directories such as `.git`, `node_modules`, `dist`, `build`, `coverage`, `test-results`, and `.myriad-commander` are ignored.
- Each test command receives `MC_AUTOTEST_CHANGED_FILES` (JSON array of relative paths), `MC_AUTOTEST_RUN_ID`, and `MC_AUTOTEST_PROJECT_ROOT` in its environment.
- Test output is bounded to the latest 24,000 characters per run; the latest 20 run records are retained in memory.
- A test command has a 30-minute timeout. Stop sends SIGTERM and the timeout escalates to SIGKILL if necessary.
- The watcher and result history live inside the MC server process. They remain active while that process is alive and are cleared when it exits; this first version does not claim survival across an MC restart or Android process death.

## Intended workflow

1. The assistant calls `autotester_start` with the active project root.
2. The assistant edits code normally through MC/Serena.
3. Auto Tester detects saved source/config changes and runs the project's test command without blocking the editing conversation.
4. The assistant checks `autotester_status` or `autotester_results` and fixes failures.
5. The assistant calls `autotester_stop` when finished.

Auto Tester does not change files, commit, install, deploy, or restart MC. The test command itself is the project's configured command and may have the side effects defined by that project.
