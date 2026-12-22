# pi-subagents

Recursive, isolated, asynchronous subagents for the [Pi coding agent](https://github.com/earendil-works/pi).

`pi-subagents` adds background delegation to Pi without external npm dependencies. Spawn several focused agents in parallel, let agents recursively delegate their own work, watch outstanding subagents in Pi's footer, and collect their results when they finish.

Based on [`williamcr01/pi-subagents`](https://github.com/williamcr01/pi-subagents) (MIT, © William Crona) — see LICENSE. This fork adds targeted/quorum checks, steer/follow-up messaging, and transcript resume.

## Features

- **Asynchronous spawning** — `spawn_agent` returns immediately while the child runs in its own Pi process and session.
- **Recursive delegation** — children can create grandchildren within the configured depth budget.
- **Parallel work** — concurrency is configurable, including unlimited mode with `maxConcurrency: -1`.
- **Status footer** — a passive footer lists outstanding subagents with model and live activity; a line disappears once its result is read.
- **Targeted checks** — `check_subagents` checks all descendants or a path-addressed subset anywhere in the tree and collects new direct-child results.
- **Tree-wide messaging** — every session (root or subagent) owns a socket, so any node messages any other node except itself: steer, follow up, interrupt, resume finished ones from transcript, or park on queued ones until they start.
- **Steering and follow-ups** — send a steer to redirect after the tool call, a follow-up to queue until settle, or an interrupt to stop the tool call at once; messaging a finished or cancelled run restarts it from its transcript in a fresh process without changing its owner.
- **Automatic delivery** — finishing sends an invisible steering ping (name + status); full results are pulled via `check_subagents`.
- **Surviving grandchildren** — a subagent whose own turn finishes while descendants still run waits in `idle` / `waiting for children` without notifying its parent. Completing children wake it in place; it settles terminal (and notifies its parent) only when its own next settle finds the subtree drained. A failed parent forwards messages and wakes to its own parent.
- **Cancellation** — abort a child's current turn by run ID, session ID, or name; its process is stopped and a later message resumes it from its transcript.
- **Reload recovery** — `/reload` interrupts live children and the fresh runtime restarts them from their transcripts; finished results are untouched and an explicit cancellation is never resurrected.
- **No added dependencies** — uses Pi's extension and TUI APIs plus Node.js built-ins.

## Install

The repo is a pi package: one command installs the extension and the skill.

```sh
# local dev (path-based; edits apply on /reload — no copy)
pi install /path/to/pi-subagents

# or from git (durable, for other machines)
pi install git:git@github.com:a913cb82/pi-subagents.git
```

Install at **user level** (no `-l`): subagents spawn children that load global extensions. Restart pi (or `/reload`).

This version requires Pi 0.85.0 or newer.

## Usage

Once installed, Pi automatically loads the extension. Ask Pi to delegate work, or use the tools directly:

```text
spawn_agent({
  task: "Inspect the authentication flow and report security risks",
  name: "auth-reviewer",
  cwd: ".",
  tools: ["read", "grep"]
})
```

Use `check_subagents` to read bodies (it never blocks). Waiting is event-driven: when you have nothing else to do, finish your turn and the completion notice wakes you. Do not sleep or poll to wait on children:

```text
check_subagents()
check_subagents({ targets: ["auth-reviewer"] })
```

Use `send_to_subagent` to steer running work or continue a finished or cancelled run. Use `cancel_subagent` to abort a run's current turn. Targets are tree paths — `/team/worker` absolute from root, `me/child`, `../sibling`, `../../grandparent` — or a full run ID, a unique run-ID prefix (including the eight characters shown in tool output), a session ID, or an exact name. Exact matches take precedence over prefixes; ambiguous targets are rejected with full run IDs for disambiguation.

## Isolation model

Each child has a separate Pi process and session, but it is not an OS sandbox. Children use the same user account, filesystem permissions, environment, and installed extensions as the parent.

A trusted parent passes project approval only when the child's canonical working directory remains inside the parent's canonical directory. A symlink that points outside that tree does not inherit approval, so Pi evaluates trust for the target directory normally.

In TUI mode a passive footer lists the subagents whose results the parent has not read yet (running children, plus finished ones with an outstanding report). Control flow is the tools, not the UI: steer with `send_to_subagent`, stop with `cancel_subagent`.

## Tools

### `spawn_agent`

Start an isolated child in the background. It returns immediately, so continue other work while the child runs.

```text
spawn_agent({
  task: "Inspect the authentication flow and report security risks",
  name: "auth-reviewer",
  cwd: ".",
  tools: ["read", "grep"]
})
```

`name` is required and must be unique among siblings. Optional fields are `cwd`, `model`, `thinking`, and an exact `tools` allowlist. Model selection is resolved as:

1. Per-spawn `model`
2. `defaultModel` in configuration
3. The creating agent's active model

Omitting `model` (and the `defaultModel` fallback) never fails the scope check: the child inherits the creating agent's active model even when that model sits outside Pi's `--models`/`enabledModels` scope. An **explicitly** requested `model` must be inside the scope. The scope and its pinned thinking levels are passed to the child; a pin is applied as the child's `--thinking` value, and an explicit `thinking` that disagrees with the pin is rejected. An empty scope keeps Pi's unrestricted model behavior.

Omitting `tools` copies the creating session's active tool set. An explicit list can only remove tools from that set, and `tools: []` starts the child with `--no-tools`. Include `spawn_agent` to allow recursive delegation. A child receives it automatically only when `spawn_agent` is active in the parent and `tools` is omitted or explicitly includes it.

Thinking level follows the same precedence and is clamped to the selected child model.

### `check_subagents`

Inspect descendants without waiting and collect newly finished direct-child bodies. Each ancestor sees a descendant execution once, without claiming the direct parent's result. `targets` narrows the check to a path-addressed subset anywhere in the tree (siblings and ancestors render read-only); only direct children are claimed:

```text
check_subagents()
check_subagents({ targets: ["/team/worker", "../sibling"] })
```

Each target is a tree path, exact name, run id, unique run-id prefix, or session id; unknown or ambiguous targets are rejected. Uncollected terminal rows hide once terminal over `hideUncollectedAfterMinutes` (default 10, display only: records and audits stay, and explicit `targets` bypass the hiding).

### `send_to_subagent`

Send a message to any tree node except this session, by path, exact name, run ID, unique run-ID prefix, or session ID. `mode: "steer"` (default) applies after the target's current tool call; `mode: "followUp"` waits for the target to settle; `mode: "interrupt"` stops a descendant's tool call and applies on arrival. Interrupt runs down the supervision line only: ancestor to descendant. Any other interrupt still steers, then the call refuses with the line rule. Idle targets start a new turn on arrival:

```text
send_to_subagent({ target: "/team/worker", message: "Focus on the token refresh path." })
send_to_subagent({ target: "../sibling", message: "When done, also audit the logout flow.", mode: "followUp" })
```

Works on running, waiting, finished, cancelled, failed, AND queued runs. A waiting parent (`idle` for live descendants), or a finished or cancelled run whose process is still alive, takes the message as a new turn in place; if that process is gone, a finished or cancelled run resumes from its transcript in a fresh process as a new execution — the record keeps its parent (no ownership theft) and the resuming session only lends its concurrency slot. Process liveness is an optimisation only for terminal runs: a finished or cancelled run receives messages in place while its process lives and resumes from transcript when it is gone. A waiting parent receives messages and child-completion notices in place; if its process is gone, the dead run is treated as failed and its traffic forwards upward. A failed target cannot receive: its message is forwarded to its nearest healthy ancestor (or the root). Never resume a subagent session with pi's own `pi -r` picker instead: the manual resume forks a divergent transcript the tree knows nothing about (records, result claiming, and cost attribution all still point at the original), so interact through these tools and use `-r` on subagent files for read-only archaeology at most. Names are required and unique among siblings so paths never go ambiguous; reload adoption suffixes past clashes automatically. Messaging a queued run parks the message until launch: queued-target messages drain at launch right behind the initial task prompt (preserving steer/follow-up modes), never ahead of it; messages aimed at a booting session wait for its first `agent_start`. Every cross message is appended to the target's audit log (`<run>.messages.json` beside its record).

Receipts name the transport honestly. Owned children go over the live channel (`... over its live channel. It applies after the current tool call.`); everything else goes by socket mesh (`... received, delivers after its current tool call` — receipt means the target's socket acknowledged it, not that it has read it). Mesh arrivals are handed to the host immediately with `triggerTurn`: while the target is busy the host queues them and applies each at its boundary (steer after the tool call, follow-up at settle); an idle target starts a turn. For a supervision-line interrupt, the target writes a `<run>.interrupting` marker, aborts its own turn with its per-turn handle, and holds the interrupt text plus any other inbound mesh messages until the aborted run settles (real Pi drops queued steer/follow-up text when the abort lands); it then injects the held messages in arrival order, with the interrupt as a fresh steer turn. The parent monitor consumes the marker on the aborted settle and keeps the record and process live instead of cancelling them; a failed bridge clears the marker so a natural abort still cancels. A starting target has no turn yet, so inbound mesh messages wait for its first `agent_start` (an interrupt waits as a steer); nothing may start a custom turn before the parent's task prompt. A frame that is too large or rejected by the peer fails immediately; only an offline or refused peer is waited on and retried once. Mesh frames carry envelope ids, and the receiver acknowledges duplicates without auditing or injecting them again. A session whose socket never binds records a `<run>.mesh-offline` marker (error plus consecutive failures) that its parent's `check_subagents` rows surface as `· mesh offline`; binds retry with count-based backoff across tool executes, and the marker clears on success.

### `cancel_subagent`

Abort any run's current turn by tree path, exact name, run ID, or session ID:

```text
cancel_subagent({ target: "auth-reviewer" })
```

Cancellation stops the child process (and its live subtree), so `send_to_subagent` resumes a cancelled child from its transcript exactly like a finished one. Natural settling never cancels the subtree: a parent whose turn finishes with live children records `idle` / `waiting for children`, sends no parent notification, and keeps its process and pipes alive so it accepts messages and child-completion notices in place. Child completions wake it; once its subtree drains and its next settle completes, it becomes terminal, notifies its parent, and is reaped. An orphan (failed or dead parent) self-finalizes at its own terminal settle and wakes its parent, which resumes from transcript if needed, climbing until a live session owns the turn. Ownership and claiming never move. Tearing down a finished or waiting session spares its live subtree; reload, quit, or a live session teardown still stops or restarts what is running.

A `/reload` tears down the extension runtime, which stops live children — but it leaves a resume marker on each one it interrupts, and the fresh runtime restarts them from their transcripts (never-started runs restart with their original task; orphans whose direct parent already settled are adopted, tagged `adopted from <parent>`, and renamed past sibling clashes). Finished children are never marked, so their results stay exactly as they were. Quits and session switches keep the plain cancel-and-stop behavior. An explicit `cancel_subagent` clears the marker, so a child stopped on purpose is never resurrected by a later start.

## Result delivery

Terminal settling sends a socket notice to the result owner plus an invisible steering ping (`name + status + run`, `display:false`, `deliverAs:steer`) that wakes the owner even mid-work; the owner decides whether to address it now or keep working. A turn that finishes while descendants still run is not terminal: it stays `idle` / `waiting for children`, sends no notice or ping, and its live monitor records child completions and wakes it in place. Only an orphan (failed parent or a parent process that is gone) finalizes its own record at terminal settle and wakes the nearest healthy ancestor, resuming from transcript when that ancestor's process is gone. Full bodies stay in the registry until `check_subagents` pulls them (once per execution). Tool results carry only subtree cost deltas, never bodies.

If a child completes several follow-ups before the parent pulls, only the latest execution is delivered. Earlier output remains available in the child's session file.

## Cost accounting

Each session's `$` meter shows its own spend plus its entire subtree: every parent tool result carries its direct children's unreported cost deltas (full token breakdown, grandchildren included by summation), reported exactly once across reloads and forks. Spend accrued after the session's final tool call is never metered; the registry (`usage` per run file) stays the exact audit source.

## Configuration

Global settings live at `~/.pi/agent/subagents.json`. A trusted project's `<configDir>/subagents.json` (`.pi` by default; Pi's `CONFIG_DIR_NAME`) can override them for that project.

```json
{
  "defaultModel": "anthropic/claude-sonnet-4-5",
  "defaultThinking": "medium",
  "maxDepth": 4,
  "maxConcurrency": -1
}
```

All fields are optional. Defaults are `maxDepth: 2` and `maxConcurrency: 10`.

- `defaultModel` — fallback model for spawns that omit `model`.
- `defaultThinking` — fallback thinking level for spawns that omit `thinking`.
- `maxDepth` — maximum recursive depth. The root is depth `0`; `maxDepth: 0` disables spawning. Descendants inherit the root limit and may only tighten it.
- `maxConcurrency` — number of children allowed to run at once per creating session. Use `-1` for unlimited or a positive integer for a limit; extra children queue automatically. Resuming a finished run waits for the resumer's slot; steering a running session does not require another slot.
- `rpcMaxLineChars` — defensive limit per child stdout JSONL record, default `67108864` (64 Mi UTF-16 code units, including an optional trailing CR but excluding LF). Must be a positive safe integer; there is no unlimited mode.
- `pruneDeliveredAfterDays` (default `14`) / `pruneDeliveredKeep` (default `50`) — rotation for delivered terminal runs: older than N days go, newest K are always kept.
- `pruneUndeliveredAfterDays` (default `30`, `0` disables) / `pruneUndeliveredKeep` (default `500`, `0` disables) — rotation for terminal runs whose result was never collected. A terminal result older than the threshold has no live claimant left, so reaping it is safe. The count cap only takes runs older than 7 days, so a burst of fresh uncollected results is never trimmed.
- `hideUncollectedAfterMinutes` (default `10`) — hide uncollected terminal rows once terminal that long. Display only: no record, audit, or sidecar changes, and explicit check targets bypass the hiding.
- `maxTurns` (default `0`, disabled) / `graceTurns` (default `5`) — backstop against stuck runaways. Every assistant turn in a child process counts (steered follow-ups included; resumes start fresh). At `maxTurns` the run gets one wrap-up steer; past `maxTurns` + `graceTurns` it is cancelled like an explicit cancel.

The `--subagent-depth N` Pi flag overrides configured depth for the tree; descendants inherit that override rather than reapplying file limits. File settings (global or trusted-project) apply only at the root; a descendant ignores them, so they can neither raise nor lower its inherited limit. An explicit descendant `--subagent-depth N` may tighten the limit and overrides file limits for its subtree. No descendant can raise an inherited limit.

## Footer

While subagents are outstanding, a passive footer lists them, indented by depth:

```text
● auth-reviewer gpt-5.5:max · running grep                                       1m12s
  ● sub-scanner gpt-5.5:high · thinking                                            45s
● test-runner gpt-5.5:off · running npm test                                      2m8s
```

Each row shows the short model id with its thinking level (`model:thinking`)
and the time it has been active, right-aligned: live rows count from
`startedAt` to now, terminal rows freeze at `finishedAt`.

A child disappears the moment its result is read by its direct parent via `check_subagents`. Grandchildren disappear when *their* parent reads them, not when the root inspects them. Non-direct rows always name their parent (`· via <name>`) so an orphaned run never looks like a promoted child once its parent is collected. Each `check_subagents` row includes its transcript path (`· transcript <path>`) when available. Uncollected terminal rows hide once terminal over 10 minutes, same as in `check_subagents`. There is no interactive panel or transcript viewer: use `check_subagents` and the child's session file for history.

## Registry maintenance

Run records accumulate in `~/.pi/agent/subagents/runs/`. On every session start the extension prunes terminal runs: delivered ones older than `pruneDeliveredAfterDays` (default 14, always keeping the newest `pruneDeliveredKeep`, default 50), and undelivered ones older than `pruneUndeliveredAfterDays` (default 30, `0` disables) or beyond the newest `pruneUndeliveredKeep` (default 500, `0` disables; the cap never takes runs younger than 7 days). The newest-K keeps apply per root tree, so one busy session never evicts another session's newest runs from the shared registry. Startup also sweeps stale socket files (claimed by no live run and nothing listening), so senders stop paying wait timeouts on dead names. Running children, queued work, and young undelivered results are never pruned. Marker sidecars of pruned runs — and orphan markers whose record is already gone — go with them. Hot paths (footer ticks, tool results, checks) share one generation-guarded scan per registry state instead of re-reading every file, so steady-state overhead is one tiny token read. Nonterminal child progress transitions update keep-alive and the progress spinner directly without rescanning the registry, full scans derive marker presence from their single directory listing instead of probing each sidecar per record, and a refresh uses one shared record snapshot for both the footer and the progress spinner.

## Development

The extension is plain TypeScript loaded directly by Pi. The regression suites use a local fake Pi child and make no API calls. Run them from this directory:

```sh
node subagents.test.cjs
node self-report.test.cjs
node mesh.test.cjs
node paths.test.cjs
node widget.test.cjs
```

Source files live in `pi/agent/extensions/subagents`, organized by responsibility:

- `index.ts` — Pi registration, lifecycle hooks, tools, and UI wiring
- `delivery.ts` — one target-delivery path: failed-node forwarding, live channel, queued parking, transcript resume
- `config.ts` — settings validation and precedence
- `registry.ts` — atomic run records, tree-path resolution, pending-message/audit/interrupt markers
- `mesh.ts` — one Unix socket per live session: tree-wide steer/followUp delivery, settle notices, presence waits
- `spawn-agent.ts` — RPC process control, concurrency, cancellation, depth enforcement, mesh sending
- `self-report.ts` — orphan completion: finalize own record at settle, wake through `delivery.ts`
- `mesh.test.cjs` / `paths.test.cjs` / `self-report.test.cjs` — socket, path-resolution, and self-report suites
- `events.ts` — child JSON event parsing and status updates
- `widget.ts` — passive footer listing unread/unfinished descendants and terminal progress sync
- `progress.ts` — terminal progress edge-triggering helpers

## License

[MIT](LICENSE) — upstream © William Crona; see LICENSE.
