# Graceful terminal

Fewer, more accurate terminal calls: `term_run` runs a shell command or an inline script and returns structured facts (exit code, signal, timeout, duration, cwd, paged output, sandbox denial), `term_output` reads the next page, `term_state` summarizes the agent's terminal state, `term_session` wraps interactive terminals, and `term_run(persist: true)` keeps a per-agent persistent shell (PTY or snapshot mode; since V5, snapshot-first with automatic routing to a PTY when needed).

## Capabilities

- **One-shot runs and scripts**: `term_run` supports `language: "shell" | "python" | "node"`; scripts run without a file (fed through stdin), `timeout` + `on_timeout` (`promote` to a background job / `kill`), and `max_bytes` paging.
- **Structured results**: `ok`/`exit_code`/`signal`/`timed_out`/`killed`/`duration_ms`/`cwd`; `stdout`/`stderr` carry `bytes`/`truncated`/`cursor`/`spill_path`; per-`kind` field sets (`foreground`/`promoted`/`background`) are closed with `additionalProperties: false`.
- **Persistent shell**: `term_run(persist: true)` keeps `cd` and exported variables; `persistentMode: auto | pty | snapshot`; `persistentPreference: snapshot | pty | off` keeps ordinary commands on the snapshot fast path and routes function/alias/`source`/interactive commands to a PTY seeded from the snapshot state.
- **Interactive terminals**: `term_session(action)` registers when the host `ctx.terminals` service is available and wraps `open`/`send`/`read`/`signal`/`close`/`list`. For a remote shell, log in through the system channel (ssh-agent, ControlMaster, `sshpass -f`, or `plink -pwfile`); the plugin never receives, stores, or forwards a password.
- **Observability and cards**: `term_state.status_meta` (schema 1) drives the Web terminal status panel and activity items; `term_run` results carry presentation metadata such as `headline`/`truncated`/`sandbox_denied`.
- **Sandbox escalation**: when the executor supports it, `sandbox_permissions` + `justification` perform a same-turn one-off escalation through the host approval service.

## Release position

`0.1.0`: first usable release (local/preview). Automated verification: unit tests and card checks pass; GUI rendering, host hot-reload and performance measurements are verified at the mechanism level rather than on a live desktop session.

## Dependencies and degradation

- One-shot tools need only the host `ctx.shell`.
- `term_session` and `term_run(persist: true)` need `ctx.terminals` (from `@deepseek-ai/dsh-experimental-terminal-bundle`). When it is absent the plugin degrades automatically: `term_session` is not registered, the persistent shell uses snapshot mode (needs `ctx.shell`), and `term_state.notes` explains why.
- In a Desktop profile with the terminal bundle enabled, the plugin and `optional-persistent-terminals` must share the same `isolate.terminals` label (see the repository `README.md`, enabling steps).
