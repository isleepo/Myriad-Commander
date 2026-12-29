# Serena work timer and heartbeat

The `serena_timer_heartbeat` MCP tool provides a persistent wall-clock work session timer with explicit task-boundary heartbeats.

## Start a work session

Call the tool with:

- `action: "start"`
- `durationMinutes: 60` (optional; defaults to 60)
- `task`: a short description of the work (optional)

The response contains a `timerId`, start time, duration, elapsed time, remaining time and `shouldContinue`.

## Work cycle

After each bounded task, call the same tool with:

- `action: "heartbeat"`
- `timerId`: the ID returned by start
- `task`: the current task description (optional)

Use the returned elapsed/remaining time and `shouldContinue` to decide whether to begin another task. When `shouldContinue` becomes false, stop selecting new tasks and report the result.

Use `action: "status"` to inspect the timer without incrementing its heartbeat count. Use `action: "stop"` to stop early.

## Persistence and boundaries

Timer state is stored at `~/.myriad-commander/serena-timer.json` with owner-only file permissions and survives MCP/Serena restarts. A second start is refused while an existing timer is active. The timer measures elapsed wall-clock time; it does not execute code, keep a model turn alive, or poll autonomously. The GPT agent must call heartbeat after each completed bounded task.

The timer is separate from Nexus session state and does not require Nexus registration.
