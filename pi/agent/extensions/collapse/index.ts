// Collapse tool calls into one-line rows — only while "Thinking blocks:
// hidden" is on. Flipping thinking to visible restores the stock tool
// sections; the toggle is read live from settings, so the next render pass
// follows it immediately (no reload).
//
// Each row is a marker, not a prompt. One leading space puts the first
// glyph on column 2, where Pi's prose, thinking rows and stock cells start:
//    read /path/to/file:10-20                    5.3k
//    $ timeout 25 ls some/dist                   0.1k
// Three levels, one meaning each: BOLD is identity (the tool name, and the
// command word of every segment of a bash/powershell command), PLAIN is the
// one specific thing acted on (file name, search pattern, path leaf, bare
// argument), DIM is everything else (gutter, dirs, operators, flags,
// numbers, ranges, timeouts, sizes, generic summaries). Violet carries the head
// because some terminals render SGR-1 weight indistinguishably; red replaces
// it when the tool failed. Rows truncate in the middle so head and tail
// survive; the count stays at the right edge.
//
// One component per run
// ---------------------
// Adjacent tool calls share ONE component (the run's first tool owns the
// trace), so Pi emits a single blank line per run instead of one per tool.
// A run continues across turn boundaries; only a turn whose VISIBLE content
// (prose or a thinking block) renders above its tools starts a new run,
// so consecutive tool-only turns stay gapless. Transcript rebuilds from
// history (startup, compaction, session switch/fork, tree navigation) give
// each historical tool its own run, so old rows never teleport.
//
// Click depth
// -----------
// Rows always rest as one-liners. A click opens that row's stock cell at the
// depth Pi currently asks for: the stock COLLAPSED cell while Pi is
// collapsed (ctrl+o off), the stock EXPANDED cell while Pi is expanded.
// Toggling ctrl+o re-depths already-open rows; clicking an open row closes
// it. Both depths are byte-identical to a real ToolExecutionComponent
// (pinned by tests).
//
// Thinking blocks keep Pi's hidden label, updated per turn to a grey preview
// with its size:
//   about something rea…lots of thoughts were here. 1.5k
// The label is a plain string, so it is rebuilt on terminal resize.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  cleanupLiveHosts,
  detachDiag,
  detachPass,
  hiddenRunCount,
  liveThinkingRunIds,
  noteSessionManager,
  pruneDetachState,
  reconcileLiveThinking,
  resetDetachState,
  runThinkingCount,
  runThinkingForTool,
} from "./detach.js";
export {
  detachDiag,
  detachPass,
  hiddenRunCount,
  resetDetachState,
  runThinkingCount,
  runThinkingForTool,
};
import {
  captureWalkerTui,
  pokeStandaloneRows,
  reconcileStreamingLabel,
  reconcileThinkingLabels,
  resetLabelsState,
  setStandaloneThinking,
  setThemeProvider,
  streamStatus,
  walkerStatus,
  walkerWidget,
  WALKER_KEY,
} from "./labels.js";
import { cancelScheduledWrappingPass, resetWrapState, scheduleWrappingPass, unwrapAll, wrappingPass, wrapStatus } from "./wrap.js";
export { captureWalkerTui, reconcileStreamingLabel, reconcileThinkingLabels, resetLabelsState, resetWrapState, scheduleWrappingPass, setStandaloneThinking, setThemeProvider, unwrapAll, wrappingPass, wrapStatus };
/** Test/replay hook: one production poll tick (settle plan, detach,
 *  wrap, relabel). The live loop calls this every second; the headless
 *  driver calls it directly instead of reimplementing the order. */
export { collapseTick };
import {
  hasProseAfterThinking,
  hasThinkingText,
  planToolRuns,
  branchToolIds,
  sessionContextEntries,
  toolTimings,
} from "./logic.js";
import {
  BREATHE_MS,
  breatheFrame,
  breatheWheel,
  clearCollapsePokes,
  builtinTools,
  clearWrappedToolNames,
  collapseDefinition,
  collapseTool,
  pokeAllCollapse,
  resetRowsState,
  wrappedToolNames,
} from "./rows.js";
export { resetRowsState };
import { currentColumns, isHiddenThinking, liveOutputPad } from "./settings.js";
import {
  applyPlannedRuns,
  armHistoryPhase,
  boundaryReasons,
  endHistoryPhase,
  entryIsLive,
  noteHistoryTimings,
  pruneTrace,
  traceBoundary,
  traceEntries,
  traceOnMessageEnd,
  traceOnMessageStart,
  traceOnMessageUpdate,
  traceOnToolExecutionStart,
  traceOwnerPoke,
  tracePokeOwner,
  traceRuns,
  traceSummary,
  timingStatus,
  liveStateEpoch,
  registerLiveWake,
} from "./trace.js";
export { armHistoryPhase };

/** Tests reset the registry through this; production never calls it. */
export { applyPlannedRuns, resetTraceState, traceEntries } from "./trace.js";
export { collapseDefinition };

// Bump on every behavior change: /collapse prints this, so a pasted line
// always identifies the running code. Forgetting this burned a session.
const COLLAPSE_REVISION = 124;


/** Slow breather cadence while no run/standalone row is live. */
const BREATHE_IDLE_MS = 1000;
const WRAP_SLOT = "__collapseWrapTool";
const POLL_SLOT = "__collapsePollTick";
const BREATHE_SLOT = "__collapseBreatheTick";
/** Newest activation in this module instance. A newer activation owns the
 *  shared globals, so an older shutdown must not clear them. */
let newestActivation = 0;
// Test surface: the shared wheel clock (quantum + wall-clock frame) and the
// repaint tick that drives live rows while they run.
export { BREATHE_MS, BREATHE_IDLE_MS, breatheFrame, breatheTick };

/** Keep the label renderer on the live TUI theme. ctx.ui.theme is a getter;
 *  storing the provider means a later theme switch is picked up without
 *  threading the ctx through the poll. */
let collapseUi: any;
function noteTheme(ctx: any): void {
  try {
    if (!ctx?.ui) return;
    collapseUi = ctx.ui;
    setThemeProvider(() => collapseUi?.theme);
  } catch {
    // No themed UI (RPC/headless): plain styling is fine.
  }
}

/** Repaint driver for live rows: an 80ms timer pokes live rows so the wheel
 *  keeps turning even when Pi's own cycle is quiet. Same cadence as Pi's
 *  Loader, arbitrary phase (see the note on breatheFrame) — no attempt to
 *  ride Pi's ticks. No live rows → no work. Unref'd so it never holds exit. */
let breatheTicks = 0;
let breatheFallbacks = 0;
let breatheLastError = "";
let cachedLiveEpoch = -1;
let cachedLiveRuns: number[] = [];
function liveRunIds(): number[] {
  const epoch = liveStateEpoch();
  if (epoch === cachedLiveEpoch) return cachedLiveRuns;
  const runs = new Set<number>();
  for (const entry of traceEntries.values()) {
    // An open row still belongs to a live run: its header wheel and elapsed
    // clock remain on screen, so excluding it here freezes the header during
    // quiet periods. The signature gate in the trace view keeps the poke
    // from repainting an unchanged open cell.
    if (!entryIsLive(entry)) continue;
    runs.add(entry.runId);
  }
  // A streaming thinking keeps its run active even when every tool settled:
  // the header's all-inclusive clock must keep ticking.
  for (const runId of liveThinkingRunIds()) runs.add(runId);
  cachedLiveEpoch = epoch;
  cachedLiveRuns = [...runs];
  return cachedLiveRuns;
}
function breatheTick(pi: ExtensionAPI): boolean {
  try {
    if (!isHiddenThinking(pi)) return false;
    // Standalone thinking blocks have no run id. Repaint them on the same
    // cadence so their wheel and elapsed clock stay live.
    const standaloneLive = pokeStandaloneRows();
    const runs = liveRunIds();
    if (runs.length === 0) return standaloneLive;
    breatheTicks++;
    let poked = 0;
    for (const runId of runs) {
      if (traceOwnerPoke.has(runId)) {
        tracePokeOwner(runId);
        poked++;
      }
    }
    if (poked === 0) {
      // Owner handle missing (stale tree): repaint everything known.
      // Same poke the visibility toggle uses; still cheap and bounded.
      pokeAllCollapse();
      breatheFallbacks++;
    }
    return true;
  } catch (error) {
    // Cosmetic only; never break the loop. Surfaced via /collapse.
    breatheLastError = error instanceof Error ? error.message : String(error);
    return false;
  }
}
function breatheStatus(): string {
  const runs = liveRunIds();
  const pokes = runs.filter((runId) => traceOwnerPoke.has(runId)).length;
  const base = `breathe: frame=${breatheFrame()} wheel=${breatheWheel()} live=${runs.length} ticks=${breatheTicks} pokes=${pokes} fallbacks=${breatheFallbacks}`;
  return breatheLastError ? `${base} err=${breatheLastError}` : base;
}
let collapseSawUI = false;
let collapseLastHidden: boolean | undefined;
/** Poll state: a full detach/wrap/label pass only when something changed
 *  (visibility, width, pad, a live thinking) or every 5th tick as a safety
 *  net. The old tick walked the whole tree every second even when idle. */
let collapseLastCols: number | undefined;
let collapseLastPad: number | undefined;
let collapseTickCount = 0;
/** A session start mounts a fresh tree; the next few ticks must heal it
 *  even if width/pad/visibility happen to match the previous world. One
 *  pass is not enough: detach first vetoes on the stock label, relabel
 *  writes ours, and the next pass lands the detach. */
let collapseFullPassesLeft = 0;

/** History groups waiting for their post-rebuild render. Pi emits session_start
 * for startup restore and session_tree / session_compact BEFORE rendering the
 * rebuilt transcript; switch/fork/reload render in a rebind after the old
 * session_shutdown. Every rebuild source waits here until its tools have
 * mounted, then applies the plan and seals the history phase. */
type PendingHistory = {
  groups: string[][];
  ids: Set<string>;
  reason: string;
  keepLivePointer: boolean;
  ticks: number;
};
let pendingHistory: PendingHistory | undefined;

function beginPendingHistory(
  groups: string[][],
  ids: Iterable<string>,
  reason: string,
  keepLivePointer: boolean,
): void {
  pendingHistory = {
    groups,
    ids: new Set(ids),
    reason,
    keepLivePointer,
    ticks: 0,
  };
}

function clearPendingHistory(): void {
  pendingHistory = undefined;
}

/** Plan a history rebuild from the current session manager. Prunes rows and
 *  detached state outside the branch, restores labels of live hosts that the
 *  rebuild will discard, and arms the phase for the render that follows.
 *  Returns the entries/groups so the caller can decide whether to wait. */
function prepareHistoryRebuild(
  pi: ExtensionAPI,
  sm: unknown,
  reason: string,
  ownTool: (name: string) => boolean,
): void {
  const entries = sessionContextEntries(sm);
  const groups = planToolRuns(entries, ownTool);
  const timings = toolTimings(entries);
  // The rebuild about to replace the chat drops every mounted tool cell.
  // Drop their visibility-toggle pokes too: poking a removed cell after
  // compaction re-renders it out of tree and can let a pruned id reclaim the
  // live run (the summary then sits above an empty collapsed block). Rows
  // mounted by the rebuild register fresh pokes as they render.
  clearCollapsePokes();
  pruneTrace(branchToolIds(entries));
  noteHistoryTimings(timings);
  cleanupLiveHosts(pi);
  pruneDetachState(new Set(traceRuns.keys()));
  collapseFullPassesLeft = Math.max(collapseFullPassesLeft, 3);
  armHistoryPhase(reason);
  const ownGroups = groups.filter((group) => group.length > 0);
  const ids = ownGroups.flat();
  if (ids.length > 0) {
    beginPendingHistory(ownGroups, ids, `${reason}-settled`, false);
  } else {
    // No own tools to wait for: the next tick seals the phase. Still keep a
    // pending marker so the tick knows a rebuild happened and heals rows.
    beginPendingHistory([], [], `${reason}-settled`, false);
  }
}

/** Apply a deferred history plan once its tools have rendered. Returns true
 * when the pending plan settled (applied or discarded). */
function settlePendingHistoryPlan(forceForLive = false): boolean {
  const pending = pendingHistory;
  if (!pending) return false;
  try {
    let matched = pending.ids.size === 0;
    if (!matched) {
      for (const id of traceEntries.keys()) {
        if (pending.ids.has(id)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) {
      // History landed: merge contiguous groups so one blank line covers
      // the block, then seal so live turns merge again. Poke to repaint:
      // the merge reassigns ownership, but rendered rows are stale until
      // Pi re-invokes their renderers — without this the non-owners keep
      // showing their single row WITH its leading blank (extra spaces
      // between tool calls) instead of going empty.
      applyPlannedRuns(pending.groups, pending.keepLivePointer);
      // No seal boundary: the settle can land mid-turn, and a fresh run id
      // there would split the live segment into adjacent blocks.
      endHistoryPhase(pending.reason, false);
      try {
        pokeAllCollapse();
      } catch {
        // Poke is cosmetic-only; the next repaint converges.
      }
      pendingHistory = undefined;
      return true;
    }
    if (forceForLive) {
      // A live event arrived before the pending history rows mounted. Sealing
      // now stops stale history state from swallowing live tools; the plan is
      // stale (or will be rebuilt by the next session event).
      endHistoryPhase(`${pending.reason}-live`);
      pendingHistory = undefined;
      return true;
    }
    // Bound the wait: render is synchronous after the event that armed us,
    // so a couple of ticks is ample. Never run full healing passes forever
    // for ids that never appear.
    pending.ticks++;
    if (pending.ticks >= 2) {
      endHistoryPhase(`${pending.reason}-expired`);
      pendingHistory = undefined;
      return true;
    }
    return false;
  } catch {
    pendingHistory = undefined;
    try {
      endHistoryPhase("pending-history-failed");
    } catch {
      // Cosmetic only.
    }
    return true;
  }
}

/** Ask the next poll(s) to run the full healing pass. Events that mount or
 *  settle rows can leave work that needs the label -> detach convergence
 *  order; idle ticks then stay cheap. */
function requestHealingPasses(count = 2): void {
  collapseFullPassesLeft = Math.max(collapseFullPassesLeft, count);
}

/** One poll tick: heal the tree when something changed (or every 5th tick
 *  as a safety net), and poke every known tool when thinking visibility
 *  flips. */
function collapseTick(pi: ExtensionAPI): void {
  try {
    if (!collapseSawUI) return;
    // Startup resume renders history after session_start: merge the
    // deferred plan first so the wrap pass below sees final ownership.
    const settledHistory = settlePendingHistoryPlan();
    const hidden = isHiddenThinking(pi);
    const cols = currentColumns();
    const pad = liveOutputPad(pi);
    collapseTickCount++;
    const fullPass = collapseFullPassesLeft > 0 || settledHistory || pendingHistory !== undefined ||
      hidden !== collapseLastHidden ||
      cols !== collapseLastCols ||
      pad !== collapseLastPad ||
      liveThinkingRunIds().length > 0 ||
      collapseTickCount % 5 === 0;
    if (fullPass) {
      if (collapseFullPassesLeft > 0) collapseFullPassesLeft--;
      detachPass(pi);
      wrappingPass(pi);
      // Reconcile is idempotent per row (message + width + pad), so this
      // relabels exactly the rows whose label no longer fits.
      reconcileThinkingLabels(pi);
    }
    collapseLastCols = cols;
    collapseLastPad = pad;
    if (collapseLastHidden === undefined || hidden === collapseLastHidden) {
      collapseLastHidden = hidden;
      return;
    }
    collapseLastHidden = hidden;
    pokeAllCollapse();
  } catch {
    // Cosmetic only; never break the loop.
  }
}

export default function (pi: ExtensionAPI) {
  const activation = ++newestActivation;
  // Slots/timers owned by this activation, so shutdown never clears a newer
  // activation's state.
  let ownWrapSlot: ((definition: any) => any) | undefined;
  let ownPollTimer: ReturnType<typeof setInterval> | undefined;
  let ownBreatheTimer: ReturnType<typeof setTimeout> | undefined;
  let ownBreatheActive = false;
  const cwd = process.cwd();
  // A newer activation replaces the shared poll/diagnostic state; an older
  // activation's shutdown must leave this fresh state alone.
  collapseSawUI = false;
  collapseLastHidden = undefined;
  collapseLastCols = undefined;
  collapseLastPad = undefined;
  collapseTickCount = 0;
  collapseFullPassesLeft = 0;
  clearPendingHistory();
  breatheTicks = 0;
  breatheFallbacks = 0;
  breatheLastError = "";
  collapseLastHidden = isHiddenThinking(pi);

  pi.registerCommand("collapse", {
    description: "Show collapse extension status (proves this revision is loaded)",
    handler: async (_args, ctx) => {
      detachPass(pi);
      wrappingPass(pi);
      // Multi-line: the diagnostics are read by humans, and one wrapped
      // paragraph buried the line that mattered.
      ctx.ui.notify(
        [
          `collapse r${COLLAPSE_REVISION}: ${isHiddenThinking(pi) ? "compact rows (thinking hidden)" : "stock sections (thinking visible)"}`,
          `${traceSummary()}; boundaries: ${boundaryReasons.join(" → ") || "none yet"}`,
          `thinking label: default (Pi stock); thinking walk: ${walkerStatus()} (${streamStatus()})`,
          `wrap: ${wrapStatus()}`,
          `hidden: ${hiddenRunCount()} run(s); detach: ${detachDiag()}`,
          `${breatheStatus()}`,
          `${timingStatus()}${uncollapsedReport(pi)}`,
        ].join("\n"),
      );
    },
  });

  // One source of truth: the same table paints the rows and builds the tools,
  // so a name can never drift between the two.
  for (const spec of Object.values(builtinTools)) {
    pi.registerTool(collapseTool(spec.create(cwd), spec.left, pi));
  }

  // Tools from other extensions and MCP servers can only collapse if they hand
  // us their definition (getAllTools exposes metadata, not renderers). Sibling
  // extensions opt in through the global slot below; anything else is listed
  // here so a plain row is never a mystery.
  function uncollapsedReport(api: ExtensionAPI): string {
    const own = new Set([...Object.keys(builtinTools), ...wrappedToolNames()]);
    let all: { name: string }[] = [];
    try {
      all = api.getAllTools?.() ?? [];
    } catch {
      return "";
    }
    const missing = all.map((tool) => tool.name).filter((name) => !own.has(name));
    return missing.length > 0 ? `; not collapsed (no definition access): ${missing.join(", ")}` : "";
  }

  // Sibling extensions (for example subagents) cannot be inspected from the
  // outside: getAllTools returns metadata but not the execute function or the
  // renderers. They call this slot at registration time instead, which keeps
  // their definition intact and only overlays the row renderers.
  const wrapSlot = (definition: any) => collapseDefinition(definition, pi);
  ownWrapSlot = wrapSlot;
  try {
    (globalThis as Record<string, unknown>)[WRAP_SLOT] = wrapSlot;
  } catch {
    // Fixture hosts without a global object: nothing to share.
  }
  pi.on("session_shutdown", (event) => {
    try {
      // A session replacement tears down this runtime and rebinds the new
      // one, rendering its history before the new session_start. Arm only
      // here (after a cancellable session_before_* has passed), never on the
      // before event: a cancelled switch/fork must not split the live run.
      const g = globalThis as Record<string, unknown>;
      // Only clear state this activation still owns: a newer activation may
      // already have replaced the slot or timer.
      if (g[WRAP_SLOT] === ownWrapSlot) delete g[WRAP_SLOT];
      if (ownPollTimer !== undefined && (g[POLL_SLOT] as { timer?: unknown } | undefined)?.timer === ownPollTimer) {
        clearInterval(ownPollTimer);
        delete g[POLL_SLOT];
      }
      if (ownBreatheTimer !== undefined && (g[BREATHE_SLOT] as { timer?: unknown } | undefined)?.timer === ownBreatheTimer) {
        clearTimeout(ownBreatheTimer);
        delete g[BREATHE_SLOT];
      }
      cancelScheduledWrappingPass(pi);
    } catch {
      // Host without globals: nothing to clear.
    }
    ownWrapSlot = undefined;
    ownPollTimer = undefined;
    ownBreatheTimer = undefined;
    ownBreatheActive = false;
    if (activation === newestActivation) {
      const reason = (event as { reason?: unknown } | undefined)?.reason;
      if (typeof reason === "string" && reason !== "quit") armHistoryPhase(`shutdown:${reason}`);
      collapseUi = undefined;
      collapseSawUI = false;
      collapseLastHidden = undefined;
      collapseLastCols = undefined;
      collapseLastPad = undefined;
      collapseTickCount = 0;
      collapseFullPassesLeft = 0;
      clearPendingHistory();
      setThemeProvider(undefined);
      registerLiveWake(undefined);
      clearCollapsePokes();
      clearWrappedToolNames();
    }
  });


  // Visibility-toggle poller: no toggle event exists, and the toggle
  // skips tool components, so poll the setting and poke known tools.
  // No unload hook exists; the previous activation's timer is replaced via
  // the shared slot. Unref'd so it never holds the process open.
  try {
    const g = globalThis as Record<string, unknown>;
    const prev = g[POLL_SLOT];
    if (typeof prev === "object" && prev !== null) clearInterval((prev as { timer: unknown }).timer as any);
    const timer = setInterval(() => {
      if ((g[POLL_SLOT] as { timer?: unknown } | undefined)?.timer !== timer) {
        clearInterval(timer);
        return;
      }
      collapseTick(pi);
    }, 1000);
    (timer as unknown as { unref?: () => void }).unref?.();
    ownPollTimer = timer;
    g[POLL_SLOT] = { timer, tick: () => collapseTick(pi) };
  } catch {
    // Timers unavailable: renders still follow the setting, minus live pokes.
  }

  // Breathing rail: 80ms pulse while live work exists, slow timeout while
  // idle (most of a session). Live mutations wake it through bumpRun; events
  // that create standalone thinking wake it directly. Same slot discipline
  // as the visibility poller; unref'd so it never holds the process open.
  const scheduleBreathe = (delay: number): void => {
    try {
      if (ownBreatheTimer !== undefined) clearTimeout(ownBreatheTimer);
    } catch {
      // Ignore a stale handle.
    }
    try {
      if (activation !== newestActivation) return;
      const g = globalThis as Record<string, unknown>;
      const timer = setTimeout(() => {
        if ((g[BREATHE_SLOT] as { timer?: unknown } | undefined)?.timer !== timer) return;
        let active = false;
        try {
          active = breatheTick(pi);
        } catch {
          active = false;
        }
        scheduleBreathe(active ? BREATHE_MS : BREATHE_IDLE_MS);
      }, delay);
      (timer as unknown as { unref?: () => void }).unref?.();
      ownBreatheTimer = timer;
      ownBreatheActive = delay <= BREATHE_MS;
      g[BREATHE_SLOT] = { timer, tick: () => breatheTick(pi) };
    } catch {
      ownBreatheTimer = undefined;
      ownBreatheActive = false;
      // Timers unavailable: live rows keep the first breathe color.
    }
  };
  const wakeBreathe = (): void => {
    if (ownBreatheTimer === undefined || ownBreatheActive) return;
    if (activation !== newestActivation) return;
    scheduleBreathe(BREATHE_MS);
  };
  try {
    const g = globalThis as Record<string, unknown>;
    const prev = g[BREATHE_SLOT];
    if (typeof prev === "object" && prev !== null) clearTimeout((prev as { timer: unknown }).timer as any);
  } catch {
    // Host without globals.
  }
  scheduleBreathe(BREATHE_IDLE_MS);
  if (activation === newestActivation) registerLiveWake(wakeBreathe);

  // Backfill from history: the newest text-bearing turn may predate this
  // extension load (or the latest turns may be encrypted), so scan the
  // branch on startup instead of waiting for a fresh text turn.
  // A new transcript block starts a fresh tool run: a following tool must
  // not join the previous run's trace (its row would teleport). Boundaries:
  // turn/message ends, non-assistant messages, foreign tools, user bash,
  // compaction, and session start (which also drops dead registrations).
  pi.on("session_start", (event, ctx) => {
    try {
      collapseFullPassesLeft = 3;
      noteTheme(ctx);
      clearCollapsePokes();
      if (ctx.hasUI) collapseSawUI = true;
      try {
        ctx.ui?.setWidget?.(WALKER_KEY, (tui: unknown) => {
          captureWalkerTui(tui);
          // The handle becomes valid inside a render; schedule the pass for
          // the tick right after it commits (coalesced, idempotent), so
          // post-reload rows converge in milliseconds, not on the 1s poll.
          scheduleWrappingPass(pi);
          return walkerWidget();
        });
      } catch {
        // No widget host (RPC/print): rows keep the stock label.
      }
      const sm = ctx.sessionManager as any;
      noteSessionManager(sm);
      // Plan from the compaction-aware context, not the raw branch. Pi
      // renders the newest compaction summary first, followed by the kept
      // entries; the raw branch still has that summary between the old and
      // new tool calls, which split one run into two touching headers.
      const entries = sessionContextEntries(sm);
      // Rebind flows rendered one run per history tool BEFORE this event
      // (anti-teleport while positions were unknown): merge contiguous
      // groups now so one blank line covers the block. Startup resume
      // (`pi`/`pi -r`) renders AFTER this event with an empty registry, so
      // sealing now would merge all of history into one run; defer instead.
      // First drop registrations that are not in this branch: a previous
      // session's rows are gone, and their args/results/thinking text must
      // not live for the rest of the process.
      const timings = toolTimings(entries);
      const groups = planToolRuns(entries, isOwnTool);
      // Keep every toolCall id in the branch, not merely the timed ones:
      // a history rebuild usually carries no timestamps, and pruning by
      // timings would delete rows that are still on screen. An empty entry
      // list with an event reason proves `/new` or a genuinely empty branch;
      // only a reason-less mock keeps the old pre-render window behavior.
      // Prune an empty branch too: `/new` has no entries, and the old
      // session's registry must not survive. Tests/mocks sometimes provide
      // no reason and an empty manager; only a real event (or a non-empty
      // branch) proves the branch is empty.
      const reason = (event as { reason?: unknown } | undefined)?.reason;
      if (entries.length > 0 || typeof reason === "string") pruneTrace(branchToolIds(entries));
      if (traceEntries.size === 0 && groups.some((group) => group.length > 0)) {
        armHistoryPhase("session-start-restore");
        beginPendingHistory(groups, groups.flat(), "session-start-restore-done", true);
      } else {
        // History is rendered before this event; keep those entries so their
        // rows stay put, but seal the run so live tools start a fresh trace.
        endHistoryPhase("session-start");
        applyPlannedRuns(groups);
        clearPendingHistory();
      }
      // Recover pre-reload execution windows from persisted message
      // timestamps, so expanding a history row shows its true duration.
      noteHistoryTimings(timings);
      // A rebuild drops the old rows; their live hosts must not leak into
      // the restored transcript. Restore labels BEFORE pruning: a live
      // host's row carries an empty hidden label, and forgetting it without
      // restoring would leave an invisible row.
      cleanupLiveHosts(pi);
      pruneDetachState(new Set(traceRuns.keys()));
      // Detach only after planning: applyPlannedRuns reassigns run ids,
      // and the replacement preview row is keyed by the final run.
      detachPass(pi, sm);
      wrappingPass(pi);
      reconcileThinkingLabels(pi);
    } catch {
      // Label update is cosmetic; never break startup.
    }
  });

  // Per-row thinking labels: reconcile whenever rows land (history),
  // stream (partials), or finalize (message_end runs before Pi's own
  // finalize, so the deferred triggers below converge on the final text).
  const reconcileRows = () => {
    reconcileThinkingLabels(pi);
  };
  pi.on("message_start", (event, ctx) => {
    noteTheme(ctx);
    requestHealingPasses(1);
    // History rendered before this live message must be settled first; an
    // unmatched stale plan is discarded rather than applied to live tools.
    settlePendingHistoryPlan(true);
    traceOnMessageStart(event);
    reconcileRows();
    // Shadow the new row before its first content lands: otherwise its
    // first paint carries the stock label and the un-healed leading spacer
    // (the row appears one line low, then jumps up when the pass runs).
    scheduleWrappingPass(pi);
  });
  pi.on("message_update", (event, ctx) => {
    noteTheme(ctx);
    traceOnMessageUpdate(event);
    const message = (event as { message?: unknown })?.message;
    // A thinking-only row that is still streaming joins its block now: its
    // own row is emptied and the run's trace carries the live preview, so
    // it never sits outside the block until message_end.
    reconcileLiveThinking(pi, message);
    // Live preview: Pi renders no thinking region until text exists, so
    // writing our label on the delta means the stock `Thinking...` never
    // paints. Throttled per row; the settle pass fixes the final count.
    // No wrapping pass here: the row-sync hook heals spacing inside Pi's
    // own update, and scheduling a full tree walk per token was the most
    // expensive thing the extension did while a model streamed.
    reconcileStreamingLabel(pi, message);
    if (hasThinkingText(message) && !hasProseAfterThinking(message)) wakeBreathe();
  });
  pi.on("message_end", (event, ctx) => {
    noteTheme(ctx);
    requestHealingPasses();
    reconcileRows();
    detachPass(pi);
    // A visible assistant stop line (tool-less error/abort, length) splits
    // the run after its thinking has had its chance to join the block
    // above the line.
    traceOnMessageEnd(event);
    wrappingPass(pi);
  });
  pi.on("tool_execution_start", (event, ctx) => {
    noteTheme(ctx);
    requestHealingPasses();
    settlePendingHistoryPlan(true);
    traceOnToolExecutionStart(event, isOwnTool);
    // The tool component now exists: a live thinking anchored to the
    // previous run can move under its own message's first tool.
    reconcileLiveThinking(pi);
    reconcileRows();
    // A tool row owned by the trace needs its wrap before the first paint.
    scheduleWrappingPass(pi);
    wakeBreathe();
  });
  pi.on("turn_end", (_event, ctx) => {
    noteTheme(ctx);
    requestHealingPasses();
    reconcileRows();
    detachPass(pi);
    wrappingPass(pi);
  });
  // Tools that opted into collapsing (the global wrap slot) render their
  // own rows, so they merge like the built-ins; anything else still splits.
  function isOwnTool(name: string): boolean {
    return !!builtinTools[name] || wrappedToolNames().includes(name);
  }
  // Pi validates user_bash results (undefined or a valid result object):
  // never leak traceBoundary's return value through the arrow body.
  pi.on("user_bash", () => {
    traceBoundary("user-bash");
  });
  // Compaction replaces the transcript with a summary + kept entries and
  // clears chatContainer when compaction_end fires after this event. Plan
  // and prune from the final context now; the render follows synchronously
  // and the pending plan settles on the next tick (or before a live event).
  pi.on("session_compact", (_event, ctx) => {
    try {
      noteTheme(ctx);
      noteSessionManager(ctx?.sessionManager);
      prepareHistoryRebuild(pi, ctx?.sessionManager, "session-compact", isOwnTool);
    } catch {
      // Fail open: arm the history phase so a failed plan still keeps the
      // rebuilt transcript one-run-per-tool until settled.
      armHistoryPhase("session-compact");
    }
  });
  // Tree navigation emits session_tree BEFORE interactive-mode clears the
  // chat and renders the new branch. Do not seal the phase here: arm it for
  // the render that follows, plan the new branch, and settle after render.
  pi.on("session_tree", (_event, ctx) => {
    try {
      noteTheme(ctx);
      noteSessionManager(ctx?.sessionManager);
      prepareHistoryRebuild(pi, ctx?.sessionManager, "session-tree", isOwnTool);
    } catch {
      armHistoryPhase("session-tree");
    }
  });
}
