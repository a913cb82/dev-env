// Tool-run registry: which adjacent tool calls share one rendered component,
// and where runs are split. See index.ts for the behaviour this implements.
import type { Box, Component } from "@earendil-works/pi-tui";
import { hasAssistantStopNotice, hasLeadingVisibleContent, isVisibleMessage } from "./logic.js";

export interface CollapseState {
  count?: number;
}

/** Renderer-owned slots. Pi passes our own previous output back as
 *  lastComponent — feeding that into the stock renderers (which reuse it as
 *  a Text via setText) crashes them into the bare fallback from the second
 *  update on. These slots keep a clean reuse chain for the stock
 *  components, plus the shared box. */
export interface CollapseSlots extends CollapseState {
  collapseCall?: Component;
  collapseResult?: Component;
  collapseBox?: Box;
  collapseInvalidate?: () => void;
  /** Hidden-mode run view, reused across renders. Rebuilding it per Pi
   *  invalidate (the breathe tick pokes every 80ms) repainted the whole
   *  open run for nothing. */
  collapseTrace?: Component;
  /** Tool id the cached view belongs to (a shared state object must not
   *  lend one tool's view to another). */
  collapseTraceId?: string;
  /** Theme the cached view was built with; a theme switch rebuilds it. */
  collapseTraceTheme?: unknown;
}

/** One entry in a same-turn tool trace. The entry doubles as the stock
 *  renderers' state object, so their component-reuse chains stay clean
 *  (see CollapseSlots). */
export interface TraceEntry extends CollapseSlots {
  id: string;
  runId: number;
  toolName: string;
  original: any;
  args: any;
  argsSig?: string;
  /** The row is opened into Pi's stock cell (per-row click). */
  rowOpen: boolean;
  expanded: boolean;
  isError: boolean;
  isPartial: boolean;
  executionStarted: boolean;
  argsComplete: boolean;
  hasResult: boolean;
  result?: any;
  /** Change detector for rebuilt result objects (partials arrive as a new
   *  object each delta; comparing only hasResult missed same-length text). */
  resultSig?: string;
  /** Pi's own execution duration, when the tool event carried one. Opened
   *  rows must use their own value: the owner context belongs to the first
   *  tool of the run, not to every row. */
  durationMs?: number;
  // Timing seeds for expanded rows (see buildOpenedRow): the original
  // renderers stamp startedAt/endedAt on context.state on first execution
  // and completion renders. Seeds land on first observation, not on expand.
  startedAt?: number;
  endedAt?: number;
  // Wall-clock first sighting of a live call, for the run header's start.
  // A call can be written long before execution starts; the header times
  // from the first visible call, not from the first executed byte. History
  // entries never use this (a rebuild's wall clock is not their start).
  firstSeenAt?: number;
  // Provenance ranks later upgrades: pi (exact live stamps) beats history
  // (persisted windows) beats fallback (wall clock at observation). Absent
  // means a renderer stamped it outside traceSync (expand-time ??=).
  startedAtSrc?: TimingSrc;
  endedAtSrc?: TimingSrc;
  // Turn stamp at first render: placement trusts a candidate run only
  // while no turn-resetting boundary fired since its tools rendered.
  turnSeq: number;
  // Created while a history rebuild was in progress (never a live turn).
  history?: boolean;
  /** This tool component's invalidate handle, kept so a run split can give
   *  the new owner its own repaint path. */
  invalidate?: () => void;
}

export type TimingSrc = "pi" | "history" | "fallback";

/** Adjacent same-turn tool calls, rendered as one component so Pi emits a
 *  single leading blank line for the whole run instead of one per tool.
 *  The FIRST tool of each run owns the trace (stable position); later tools
 *  render nothing. Keyed by toolCallId; only live-observed tools join, so
 *  history can never teleport (unregistered tools fall back to single rows). */
// Entries are live-observed; session_start prunes the ones outside the
// current branch (pruneTrace). Until then a dropped entry would blank a row
// that is still on screen, so only that branch-aware pass removes them.
// Size is proportional to the active transcript, not elapsed time.
export const traceEntries = new Map<string, TraceEntry>();
export const traceRuns = new Map<number, string[]>();
export const traceOwnerPoke = new Map<number, () => void>();
// Tool ids removed by a branch-aware prune. A still-mounted component from
// before a compaction/tree switch can be invalidated by a late timer or host
// repaint; without this tombstone its renderCall would re-register the id
// into whatever run is current (often becoming owner and hiding the real
// live block). Kept ids are unblocked so branch switches can restore them.
const prunedIds = new Set<string>();
const PRUNED_ID_LIMIT = 2048;
function tombstonePrunedId(id: string): void {
  prunedIds.add(id);
  if (prunedIds.size > PRUNED_ID_LIMIT) {
    const oldest = prunedIds.values().next().value;
    if (oldest !== undefined) prunedIds.delete(oldest);
  }
}
/** Execution windows recovered from persisted history (see toolTimings in
 *  logic): keyed by toolCallId, filled at session_start. Entries adopt
 *  them below Pi's live stamps but above wall-clock fallbacks. */
const historyTimings = new Map<string, { startedAt?: number; endedAt?: number }>();
export function noteHistoryTimings(timings: Map<string, { startedAt?: number; endedAt?: number }>): void {
  historyTimings.clear();
  if (timings) for (const [id, t] of timings) historyTimings.set(id, t);
  // Rebind flows mount and paint history BEFORE session_start recovers the
  // persisted windows. Upgrade entries that already exist now, not on some
  // later renderCall that may never come: bump their runs so a header painted
  // with the reload-age fallback repaints with the true duration.
  const touched = new Set<number>();
  for (const entry of traceEntries.values()) {
    const hist = historyTimings.get(entry.id);
    let changed = false;
    // A Pi end from a replayed component is an artifact, not an exact stamp:
    // drop it even when no history window exists to replace it.
    if (entry.endedAtSrc === "pi" && !entry.executionStarted) {
      entry.endedAt = undefined;
      entry.endedAtSrc = undefined;
      changed = true;
    }
    if (hist && (entry.startedAt === undefined || entry.startedAtSrc === "fallback" || entry.startedAtSrc === undefined)) {
      if (typeof hist.startedAt === "number" &&
        (entry.startedAt !== hist.startedAt || entry.startedAtSrc !== "history")) {
        entry.startedAt = hist.startedAt;
        entry.startedAtSrc = "history";
        changed = true;
      }
    }
    if (hist && (entry.endedAt === undefined || entry.endedAtSrc === "fallback" || entry.endedAtSrc === undefined)) {
      if (typeof hist.endedAt === "number" &&
        (entry.endedAt !== hist.endedAt || entry.endedAtSrc !== "history")) {
        entry.endedAt = hist.endedAt;
        entry.endedAtSrc = "history";
        changed = true;
      }
    }
    if (changed) touched.add(entry.runId);
  }
  for (const runId of touched) bumpRun(runId);
}

/** One-line timing diagnostics for /collapse: history windows recovered
 *  vs stamps adopted per source. A wrong duration points at its link:
 *  history=0 means session_start never filled the map; stamps stuck on
 *  fallback/renderer while windows exist means adoption is losing. */
export function timingStatus(): string {
  let sPi = 0, sHist = 0, sFb = 0, sRen = 0, sUn = 0;
  let ePi = 0, eHist = 0, eFb = 0, eRen = 0, eUn = 0;
  for (const entry of traceEntries.values()) {
    if (entry.startedAt === undefined) sUn++;
    else if (entry.startedAtSrc === "pi") sPi++;
    else if (entry.startedAtSrc === "history") sHist++;
    else if (entry.startedAtSrc === "fallback") sFb++;
    else sRen++;
    if (entry.endedAt === undefined) eUn++;
    else if (entry.endedAtSrc === "pi") ePi++;
    else if (entry.endedAtSrc === "history") eHist++;
    else if (entry.endedAtSrc === "fallback") eFb++;
    else eRen++;
  }
  return `timing: history=${historyTimings.size} windows; start(pi=${sPi} history=${sHist} fallback=${sFb} renderer=${sRen} unset=${sUn}); end(pi=${ePi} history=${eHist} fallback=${eFb} renderer=${eRen} unset=${eUn})`;
}
let traceRunId = 0;
/** Monotonic allocator. Run ids are never reused: the join pointer may move
 *  backwards after a re-plan, but a fresh id must never collide with one a
 *  planned group already owns. */
let nextRunId = 0;
function allocRunId(): number {
  return ++nextRunId;
}

/** True while the transcript is being rebuilt from history (startup and
 *  compaction). Nothing separates those messages, so merging would stack
 *  every past tool call into the oldest row's slot (rows teleport). During
 *  the build each tool gets its own run — history keeps its per-tool gaps,
 *  and live turns below it merge as usual. */
let traceHistoryPhase = true;
let historyTimer: ReturnType<typeof setTimeout> | undefined;

/** Arm the history pass before Pi rebuilds the transcript (compaction,
 *  session switch/fork, tree navigation). The rebuild renders each tool from
 *  that branch's history; without this, ids the registry has never seen
 *  would all join the current run and stack into the first row's slot.
 *  Disarmed by the completion event, or by any live event, whichever first —
 *  with a timer as a backstop for aborted switches. */
export function armHistoryPhase(reason: string): void {
  traceBoundary(reason);
  traceHistoryPhase = true;
  if (historyTimer !== undefined) clearTimeout(historyTimer);
  try {
    historyTimer = setTimeout(() => {
      traceHistoryPhase = false;
      historyTimer = undefined;
    }, 5000);
    (historyTimer as unknown as { unref?: () => void }).unref?.();
  } catch {
    // No timers: the completion/live events still disarm it.
  }
}

/** Message sequence for the "visible content already split this turn" guard. */
let messageSeq = 0;
let visibleBumpSeq = -1;

/** Row/runs summary for `/collapse`: how many rows the newest run holds, and
 *  how many runs are live. A gap between rows means two runs, so this says
 *  whether the rows you are looking at were ever merged. */
export function traceSummary(): string {
  const runs = [...traceRuns.entries()].filter(([, ids]) => ids.length > 0);
  if (runs.length === 0) return "trace: empty";
  const newest = runs.reduce((a, b) => (a[0] >= b[0] ? a : b));
  return `trace: newest run #${newest[0]} has ${newest[1].length} row(s); ${runs.length} run(s) live`;
}

/** A new transcript block starts: the next tool begins a fresh run.
 *  The reason is kept for `/collapse`: when rows show an unexpected gap,
 *  the report says exactly which boundary split them. */
export const boundaryReasons: string[] = [];
/** Turn-resetting boundary counter. Same-turn content splits (trailing
 *  prose) reposition runs but never close a turn: only hard boundaries
 *  (user messages, session starts, foreign tools) strand thinking. */
let hardBoundarySeq = 0;

/** Per-run change counter. A run's view repaints only when its own snapshot
 *  moves; the old global revision made every live delta repaint every
 *  settled run in the transcript. */
const runRevisions = new Map<number, number>();
export function runRevision(runId: number): number {
  return runRevisions.get(runId) ?? 0;
}
export function bumpRun(runId: number): void {
  runRevisions.set(runId, (runRevisions.get(runId) ?? 0) + 1);
  liveStateVersion++;
  try {
    liveWakeHook?.();
  } catch {
    // Wake is an optimization only; never break a render.
  }
}
type LiveWakeHook = () => void;
let liveWakeHook: LiveWakeHook | undefined;
/** Register the breather wake hook. A live row mutation bumps a run, which
 *  wakes an idle breather back to the 80ms cadence without polling. */
export function registerLiveWake(hook: LiveWakeHook | undefined): void {
  liveWakeHook = hook;
}

/** Monotonic version of anything that can change `liveRunIds()` (live tool
 *  rows or live thinking runs). The 80ms breather caches its scan by this
 *  version, so an idle transcript is not walked 12.5 times a second. */
let liveStateVersion = 0;
export function liveStateEpoch(): number {
  return liveStateVersion;
}
export function bumpLiveState(): void {
  liveStateVersion++;
}

/** Cached tool-derived facts for one run, keyed by its revision. The frame
 *  loop asks every mounted member about its run; without this cache the
 *  owner scanned the whole run (names, liveness, errors) on every frame,
 *  which made a run of k tools cost O(k^2) per frame. */
interface RunSummary {
  live: boolean;
  errorCount: number;
  toolNames: string[];
  /** Cheap per-row state for the paint gate: open, streaming, count. */
  rowMask: string;
}
const runSummaryCache = new Map<number, { rev: number; summary: RunSummary }>();
/** Newest-tool stamp per run: the turn a run's tools rendered in. */
const runTurnSeq = new Map<number, number>();
export function traceBoundary(reason = "?") {
  traceRunId = allocRunId();
  hardBoundarySeq++;
  boundaryReasons.push(`${reason}#${traceRunId}`);
  if (boundaryReasons.length > 8) boundaryReasons.shift();
  return reason;
}
/** Same-turn split (leading/trailing prose): new run, same turn. */
function traceSoftBoundary(reason = "?") {
  traceRunId = allocRunId();
  boundaryReasons.push(`${reason}#${traceRunId}`);
  if (boundaryReasons.length > 8) boundaryReasons.shift();
  return reason;
}
/** True while no turn-resetting boundary fired since the run's tools
 *  rendered: a guessed thinking host from this run is still its turn. */
export function isTurnCurrent(runId: number): boolean {
  return runTurnSeq.get(runId) === hardBoundarySeq;
}

/** Test-only: clear registry state so a render test starts from a known
 *  world. Exported as a module symbol (not a global) — production code never
 *  calls it. */
export function resetTraceState(): void {
  for (const entry of traceEntries.values()) clearEntryTimers(entry);
  traceEntries.clear();
  traceRuns.clear();
  traceOwnerPoke.clear();
  prunedIds.clear();
  historyTimings.clear();
  plannedRunById.clear();
  runOpen.clear();
  runTurnSeq.clear();
  hardBoundarySeq = 0;
  boundaryReasons.length = 0;
  try {
    if (historyTimer !== undefined) clearTimeout(historyTimer);
  } catch {
    // No timers: nothing to clear.
  }
  historyTimer = undefined;
  messageSeq = 0;
  visibleBumpSeq = -1;
  nextRunId = 0;
  traceRunId = allocRunId();
  traceHistoryPhase = false;
  runRevisions.clear();
  runSummaryCache.clear();
  liveStateVersion++;
}

/** Run-level header: every run rests closed (one header line), live or
 *  settled; a click opens the per-row view. The resting header carries the
 *  live wheel while any tool or thinking is active, so progress stays
 *  visible collapsed. */
const runOpen = new Set<number>();

/** Per-line state owned by another module (detach's thinking previews) must
 *  return to its one-line form when the run closes, exactly like a tool
 *  row. A small hook keeps trace free of a detach import cycle. */
type RunCloseHook = (runId: number) => void;
let runCloseHook: RunCloseHook | undefined;
export function registerRunClose(hook: RunCloseHook): void {
  runCloseHook = hook;
}

export function isRunOpen(runId: number): boolean {
  return runOpen.has(runId);
}

export function toggleRunOpen(runId: number): void {
  bumpRun(runId);
  if (runOpen.has(runId)) {
    runOpen.delete(runId);
    // Closing the block is an explicit return to the one-line view. Every
    // line the user had opened inside it must not survive the collapse and
    // turn the next open into a surprise stock cell or full thinking text.
    for (const id of traceRuns.get(runId) ?? []) {
      const entry = traceEntries.get(id);
      if (entry) {
        entry.rowOpen = false;
        clearEntryTimers(entry);
      }
    }
    try {
      runCloseHook?.(runId);
    } catch {
      // Cosmetic only: a missed reset leaves the old per-line depth.
    }
  } else {
    runOpen.add(runId);
  }
}

/** A tool call is live while Pi streams it, executes it, or streams its
 *  partial result. `isPartial` is the normal signal; the second arm covers
 *  a call being written before Pi flips that flag. History rows never count:
 *  their missing result is not live progress.
 */
export function entryIsLive(entry: TraceEntry | undefined): boolean {
  if (!entry || entry.isError) return false;
  return entry.isPartial || (!entry.history && !entry.argsComplete && !entry.hasResult);
}

/** Clear timers a stock renderer may have stashed on this entry (Pi's bash
 *  timer stores `state.interval` and normally clears it in the stock result
 *  renderer, which the hidden path never invokes). */
export function clearEntryTimers(entry: TraceEntry | undefined): void {
  if (!entry) return;
  try {
    const state = entry as unknown as { interval?: unknown };
    if (state.interval !== undefined) {
      try {
        if (typeof clearInterval === "function") clearInterval(state.interval as any);
      } catch {
        // Already cleared or a mocked handle.
      }
      state.interval = undefined;
    }
  } catch {
    // Cosmetic only.
  }
}

export function runHasLive(runId: number): boolean {
  return traceRunSummary(runId).live;
}

/** Snapshot of the tool-derived run facts, recomputed only when the run's
 *  revision changes. Callers that need fresh data after a mutation bump the
 *  run first (traceUpsert/traceSync/toggleRunOpen/detach). */
export function traceRunSummary(runId: number): RunSummary {
  const rev = runRevision(runId);
  const hit = runSummaryCache.get(runId);
  if (hit && hit.rev === rev) return hit.summary;
  const toolNames: string[] = [];
  let live = false;
  let errorCount = 0;
  let rowMask = "";
  for (const id of traceRuns.get(runId) ?? []) {
    const entry = traceEntries.get(id);
    if (!entry) continue;
    toolNames.push(entry.toolName);
    if (entry.isError) errorCount++;
    if (!live && entryIsLive(entry)) live = true;
    rowMask += `${entry.rowOpen ? 1 : 0}${entry.isPartial ? 1 : 0}${entry.count ?? ""}|`;
  }
  const summary = { live, errorCount, toolNames, rowMask };
  runSummaryCache.set(runId, { rev, summary });
  return summary;
}


/** The run the next live tool will join (the join pointer). Live thinking
 *  that already grew its own toolCall (same message) belongs to this run
 *  even before the tool component mounts and traces. */
export function joinRunId(): number {
  return traceRunId;
}

/** History-planned run for a toolCall id, if the startup plan named it. */
export function plannedRunFor(toolCallId: string): number | undefined {
  return plannedRunById.get(toolCallId);
}

/** History runs planned at session_start (see planToolRuns in logic): the
 *  rebuild rendered one run per tool before this event, so merge each
 *  contiguous group into one run here. Every component repaints from this
 *  registry, so the next frame shows the same gapless layout live turns
 *  get. Groups never span visible content, so no row moves above its own
 *  context. Entries the planner could not place keep single-row runs. */
const plannedRunById = new Map<string, number>();

/** Run ids are an implementation detail: a history re-plan reassigns every
 *  entry to a fresh run. Modules that key state by run id (detach's stashed
 *  thinkings) register here so their state moves with the entries instead of
 *  pointing at a run that no longer exists. */
type RunRemapHook = (oldToNew: Map<number, number[]>) => void;

/** Record that `oldId`'s state belongs under `newId`. A re-plan can split
 *  one old run across several groups, so the target list, not a single id,
 *  is the honest shape. */
function noteRemap(map: Map<number, number[]>, oldId: number, newId: number): void {
  if (oldId === newId) return;
  const targets = map.get(oldId) ?? [];
  if (!targets.includes(newId)) targets.push(newId);
  map.set(oldId, targets);
}
let runRemapHook: RunRemapHook | undefined;

export function registerRunRemap(hook: RunRemapHook): void {
  runRemapHook = hook;
}

export function applyPlannedRuns(groups: string[][], keepLivePointer = false): void {
  plannedRunById.clear();
  runRevisions.clear();
  runSummaryCache.clear();
  const byId = new Map(traceEntries);
  const planned = new Set<string>();
  const oldToNew = new Map<number, number[]>();
  const oldOpen = new Set(runOpen);
  const oldPokes = new Map(traceOwnerPoke);
  const oldOwners = new Map<number, string | undefined>();
  for (const [runId, ids] of traceRuns) oldOwners.set(runId, ids[0]);
  traceRuns.clear();
  traceOwnerPoke.clear();
  runTurnSeq.clear();
  for (const group of groups) {
    const ids = group.filter((id) => byId.has(id));
    if (ids.length === 0) continue;
    const runId = allocRunId();
    let turn = 0;
    for (const id of ids) {
      const entry = byId.get(id)!;
      noteRemap(oldToNew, entry.runId, runId);
      entry.runId = runId;
      planned.add(id);
      plannedRunById.set(id, runId);
      if (entry.turnSeq > turn) turn = entry.turnSeq;
    }
    traceRuns.set(runId, [...ids]);
    runTurnSeq.set(runId, turn);
  }
  // Everything the plan did not name keeps the grouping it already had.
  // Assigning one run per tool here scattered live runs that happened to be
  // in flight while the deferred history plan settled — one header became
  // several adjacent ones with no visible message between them.
  const orphans = new Map<number, string[]>();
  for (const [id, entry] of byId) {
    if (planned.has(id)) continue;
    const ids = orphans.get(entry.runId) ?? [];
    ids.push(id);
    orphans.set(entry.runId, ids);
  }
  // History orphans keep one run each (anti-teleport while positions were
  // unknown). Live orphans keep the grouping they already had.
  let lastLiveRun: number | undefined;
  for (const ids of orphans.values()) {
    const live = ids.some((id) => byId.get(id)!.history !== true);
    const runId = allocRunId();
    let turn = 0;
    for (const id of ids) {
      const entry = byId.get(id)!;
      noteRemap(oldToNew, entry.runId, runId);
      entry.runId = runId;
      if (entry.turnSeq > turn) turn = entry.turnSeq;
    }
    traceRuns.set(runId, [...ids]);
    runTurnSeq.set(runId, turn);
    // A live orphan keeps the turn it rendered in; without the stamp the
    // next thinking guess would defer as if a turn boundary had fired.
    // Several live groups can survive a re-plan: the join pointer must name
    // the newest (highest run id), not whichever the Map iterated last.
    if (live && (lastLiveRun === undefined || runId > lastLiveRun)) lastLiveRun = runId;
  }
  // A run the user opened stays open across a re-plan; if the planner split
  // it, the first target keeps the state (the others start closed).
  const carriedOpen = new Set<number>();
  for (const [oldId, targets] of oldToNew) {
    if (oldOpen.has(oldId) && targets[0] !== undefined) carriedOpen.add(targets[0]);
  }
  runOpen.clear();
  for (const runId of carriedOpen) runOpen.add(runId);
  // A split of an open run leaves only its first target open; rows moved to
  // a closed target must reset their per-row depth or they open as stock
  // cells on the next click.
  for (const entry of traceEntries.values()) {
    if (!runOpen.has(entry.runId)) entry.rowOpen = false;
  }
  // traceRunId always names the run the next tool joins. With live entries
  // in flight it must stay on the newest live run, or the next tool opens a
  // second block with no visible message between them (the deferred history
  // plan settles on a poll, so this path runs mid-turn). A pure history
  // re-plan leaves it on a fresh run instead, so live tools never collide
  // into the last history run.
  // Only the deferred STARTUP plan keeps the live pointer: it settles on a
  // poll with no boundary since the history was rendered. A switch/fork/seal
  // already bounded, so those tools belong to another session and the next
  // live tool must start a fresh run.
  if (keepLivePointer && lastLiveRun !== undefined && traceRuns.has(lastLiveRun)) traceRunId = lastLiveRun;
  else traceRunId = allocRunId();
  // Carry owner invalidate handles across the re-plan before the remap hook
  // runs: the hook pokes moved live thinking revisions, and an empty map made
  // those pokes silent until some unrelated interaction triggered a frame.
  // Only the run whose owner id is the same tool component inherits a poke:
  // copying a dead owner's handle to another target would invalidate a
  // component that is no longer in the transcript (and could resurrect a
  // pruned row during compaction).
  const oldPokeByOwner = new Map<string, () => void>();
  for (const [oldId, poke] of oldPokes) {
    const ownerId = oldOwners.get(oldId);
    if (ownerId !== undefined && byId.has(ownerId)) oldPokeByOwner.set(ownerId, poke);
  }
  for (const [newId, ids] of traceRuns) {
    const ownerId = ids[0];
    const poke = ownerId !== undefined ? oldPokeByOwner.get(ownerId) : undefined;
    if (poke) traceOwnerPoke.set(newId, poke);
  }
  try {
    runRemapHook?.(oldToNew);
  } catch {
    // A remap listener must never break the re-plan.
  }
}

/** Drop registrations that are not part of the current branch. Called at
 *  session_start after the branch's plan is known: the old session's rows
 *  are gone, so keeping their entries only retains full args/results and
 *  thinking text for the life of the process. Entries still on screen are
 *  always part of the branch and survive. Returns how many were dropped. */
export function pruneTrace(keepIds: ReadonlySet<string>): number {
  for (const id of keepIds) prunedIds.delete(id);
  const oldOwners = new Map<number, string | undefined>();
  for (const [runId, ids] of traceRuns) oldOwners.set(runId, ids[0]);
  let removed = 0;
  for (const id of [...traceEntries.keys()]) {
    if (keepIds.has(id)) continue;
    clearEntryTimers(traceEntries.get(id));
    traceEntries.delete(id);
    tombstonePrunedId(id);
    removed++;
  }
  // Rebuild run -> ids from the survivors. A run with no surviving row is
  // dead: drop its poke handle, open flag and turn stamp so a stale run id
  // can never be poked or rejoined.
  const runs = new Map<number, string[]>();
  for (const [id, entry] of traceEntries) {
    const ids = runs.get(entry.runId) ?? [];
    ids.push(id);
    runs.set(entry.runId, ids);
  }
  traceRuns.clear();
  for (const [runId, ids] of runs) {
    traceRuns.set(runId, ids);
    // A surviving run can lose rows (compaction keeps a suffix). The
    // owner's cached frame must notice the new count/owner.
    bumpRun(runId);
  }
  for (const runId of [...traceOwnerPoke.keys()]) {
    const newOwner = runs.get(runId)?.[0];
    // Also drop a surviving run's poke when its owner row was pruned: the
    // cached invalidate belongs to a component removed by the rebuild (or
    // worse, to a pruned row still holding a host reference).
    if (newOwner === undefined || newOwner !== oldOwners.get(runId)) traceOwnerPoke.delete(runId);
  }
  for (const runId of [...runOpen]) if (!runs.has(runId)) runOpen.delete(runId);
  for (const runId of [...runTurnSeq.keys()]) if (!runs.has(runId)) runTurnSeq.delete(runId);
  for (const runId of [...runRevisions.keys()]) if (!runs.has(runId)) runRevisions.delete(runId);
  for (const runId of [...runSummaryCache.keys()]) if (!runs.has(runId)) runSummaryCache.delete(runId);
  for (const id of [...plannedRunById.keys()]) if (!traceEntries.has(id)) plannedRunById.delete(id);
  for (const id of [...historyTimings.keys()]) if (!keepIds.has(id)) historyTimings.delete(id);
  // The join pointer may name a run that just died; the next live tool must
  // start a fresh block rather than join an empty one.
  if (!runs.has(traceRunId)) traceRunId = allocRunId();
  return removed;
}

export function traceOwnerId(runId: number): string | undefined {
  return traceRuns.get(runId)?.[0];
}

export function tracePokeOwner(runId: number): void {
  try {
    traceOwnerPoke.get(runId)?.();
  } catch {
    // Cosmetic only.
  }
}

/** First render wins: registration order is transcript order. Only wrapped
 *  built-in tools reach this (custom/MCP tools keep their own renderers), so
 *  any call with an id joins a run. Syncing happens separately so first
 *  contact always counts as a change. */
export function traceUpsert(toolName: string, toolCallId: unknown, original: any): TraceEntry | undefined {
  if (typeof toolCallId !== "string" || !toolCallId) return undefined;
  if (prunedIds.has(toolCallId)) return undefined;
  let entry = traceEntries.get(toolCallId);
  if (!entry) {
    entry = {
      id: toolCallId,
      // Late render of a planned history tool (or a live tool reusing an
      // id): rejoin its run instead of starting a new one.
      runId: plannedRunById.get(toolCallId) ?? traceRunId,
      toolName,
      original,
      args: undefined,
      // History's first sighting is the rebuild, not the call. Live runs
      // time from the first visible call, including argument streaming.
      firstSeenAt: traceHistoryPhase || plannedRunById.has(toolCallId) ? undefined : Date.now(),
      rowOpen: false,
      expanded: false,
      isError: false,
      isPartial: false,
      executionStarted: false,
      argsComplete: false,
      hasResult: false,
      turnSeq: hardBoundarySeq,
      // Created during a history rebuild? Live tools must never be merged
      // into that run, and the run pointer must not stop on it.
      history: traceHistoryPhase,
    };
    traceEntries.set(toolCallId, entry);
    bumpRun(entry.runId);
    const run = traceRuns.get(entry.runId) ?? [];
    run.push(toolCallId);
    traceRuns.set(entry.runId, run);
    runTurnSeq.set(entry.runId, hardBoundarySeq);
    // Rebuilding from history: one run per tool (see traceHistoryPhase).
    if (traceHistoryPhase) traceRunId = allocRunId();
  }
  return entry;
}

/** Sync live fields into the entry. Returns true when anything observable
 *  changed (so the owner knows to repaint). Poke only on change: poking
 *  unconditionally would invalidate -> re-render -> poke forever. */

/** Exact up to this many characters; beyond it only the head, the tail and
 *  the lengths are compared. A row is truncated in the middle, so a change
 *  deep inside a large argument cannot be displayed anyway. */
const EXACT_ARGS_CHARS = 4096;
const SIGNATURE_CHARS = 96;
const SIGNATURE_NODES = 256;

/** Bounded structural signature for large arguments. Strings are leaves:
 *  their length is O(1), and only the displayed head/tail are copied. The
 *  old version summed only TOP-LEVEL strings, so `edit` (strings nested in
 *  `edits[]`) fell through to a full JSON.stringify on every delta. */
function boundedSignature(value: any, depth: number, state: { nodes: number }): string {
  if (state.nodes > SIGNATURE_NODES) return "…";
  if (typeof value === "string") {
    return `s${value.length}\0${value.slice(0, SIGNATURE_CHARS)}\0${value.slice(-SIGNATURE_CHARS)}`;
  }
  if (value === null) return "null";
  if (typeof value !== "object") return `${typeof value}:${String(value)}`;
  state.nodes++;
  if (depth > 12) return "…";
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length && state.nodes <= SIGNATURE_NODES; i++) {
      parts.push(boundedSignature(value[i], depth + 1, state));
    }
    if (value.length > parts.length) parts.push(`…${value.length - parts.length}`);
    return `[${parts.join(",")}]`;
  }
  const parts: string[] = [];
  for (const key of Object.keys(value)) {
    if (state.nodes > SIGNATURE_NODES) {
      parts.push("…");
      break;
    }
    state.nodes++;
    parts.push(`${key}=${boundedSignature(value[key], depth + 1, state)}`);
  }
  return `{${parts.join(",")}}`;
}

/** Change detection for tool arguments. Never serializes a large value:
 *  walk the tree once (strings are length-only leaves) and serialize exactly
 *  only when the whole shape fits the exact budget. */
function argsSignature(args: any, exact = false): string {
  try {
    if (args === null || typeof args !== "object") return JSON.stringify(args ?? null);
    // An OPEN row renders the full stock cell: every value is visible, so
    // the bounded signature (head/tail only) would miss edits deep inside a
    // large array. Closed rows keep the cheap path; open rows pay for truth.
    if (exact) return JSON.stringify(args);
    let total = 0;
    let nodes = 0;
    let tooBig = false;
    const measure = (value: any, depth: number): void => {
      if (tooBig) return;
      if (++nodes > SIGNATURE_NODES * 4) {
        tooBig = true;
        return;
      }
      if (typeof value === "string") {
        total += value.length;
        if (total > EXACT_ARGS_CHARS) tooBig = true;
        return;
      }
      if (value === null || typeof value !== "object") {
        total += 8;
        if (total > EXACT_ARGS_CHARS) tooBig = true;
        return;
      }
      if (depth > 12) {
        tooBig = true;
        return;
      }
      if (Array.isArray(value)) {
        total += 2;
        for (const item of value) measure(item, depth + 1);
      } else {
        for (const key of Object.keys(value)) {
          total += key.length + 4;
          measure(value[key], depth + 1);
        }
      }
    };
    measure(args, 0);
    if (!tooBig && total <= EXACT_ARGS_CHARS) return JSON.stringify(args);
    return boundedSignature(args, 0, { nodes: 0 });
  } catch {
    return "?";
  }
}

/** Change detection for results. A partial result arrives as a fresh object
 *  each delta; comparing only `hasResult` missed a text change that kept the
 *  same character count. Head/tail + length is enough for a truncated row. */
function resultSignature(result: any): string {
  try {
    if (!result || typeof result !== "object") {
      return `v${boundedSignature(result, 0, { nodes: 0 })}`;
    }
    const content = (result as { content?: unknown })?.content;
    if (!Array.isArray(content)) {
      return `r${boundedSignature(result, 0, { nodes: 0 })}`;
    }
    let total = 0;
    let head = "";
    let tail = "";
    for (const part of content) {
      const text = typeof (part as { text?: unknown })?.text === "string"
        ? (part as { text: string }).text
        : "";
      total += text.length;
      if (head.length < SIGNATURE_CHARS * 2) {
        head += text.slice(0, SIGNATURE_CHARS * 2 - head.length);
      }
      if (text) {
        // Never concatenate the whole text just to keep its tail: a 10MB
        // partial result allocated 10MB per delta in the old expression.
        tail = text.length >= SIGNATURE_CHARS * 2
          ? text.slice(-SIGNATURE_CHARS * 2)
          : (tail + text).slice(-SIGNATURE_CHARS * 2);
      }
    }
    // Part boundaries, non-text parts (images) and details (edit diffs,
    // truncation metadata) are all row-visible state. Sample the ends for
    // pathological part counts; boundedSignature never walks huge strings.
    const sample = 16;
    const parts: string[] = [];
    if (content.length <= sample * 2) {
      for (const part of content) parts.push(boundedSignature(part, 0, { nodes: 0 }));
    } else {
      for (let i = 0; i < sample; i++) parts.push(boundedSignature(content[i], 0, { nodes: 0 }));
      parts.push(`…${content.length - sample * 2}`);
      for (let i = content.length - sample; i < content.length; i++) {
        parts.push(boundedSignature(content[i], 0, { nodes: 0 }));
      }
    }
    const details = boundedSignature((result as { details?: unknown }).details, 0, { nodes: 0 });
    const error = (result as { isError?: unknown })?.isError ? 1 : 0;
    return `c${content.length}\0${total}\0${head}\0${tail}\0${error}\0p${parts.join(",")}\0d${details}`;
  } catch {
    return "?";
  }
}

export function traceSync(
  entry: TraceEntry,
  args: any,
  context: any,
  count?: number,
  result?: unknown,
): boolean {
  let changed = false;
  // Identity first: Pi hands the same args object back on every render pass,
  // so a re-render costs nothing. Serialize only when the object changed.
  if (entry.args !== args) {
    const sig = argsSignature(args, entry.rowOpen || entry.expanded);
    if (entry.argsSig !== sig) {
      entry.argsSig = sig;
      changed = true;
    }
    // Adopt the object either way: equal content renders the same, and the
    // identity check above then skips serializing on the next pass.
    entry.args = args;
  }
  const flags = {
    isError: !!context?.isError,
    isPartial: !!context?.isPartial,
    executionStarted: !!context?.executionStarted,
    argsComplete: !!context?.argsComplete,
  };
  for (const key of Object.keys(flags) as (keyof typeof flags)[]) {
    if (entry[key] !== flags[key]) {
      (entry as any)[key] = flags[key];
      changed = true;
    }
  }
  // Counts also flow through each tool's own renderer state (set by its
  // result slot), so rows stay live even before a result sync lands.
  const syncedCount = count ?? (context?.state as { count?: number } | undefined)?.count;
  if (syncedCount !== undefined && entry.count !== syncedCount) {
    entry.count = syncedCount;
    changed = true;
  }
  if (result !== undefined) {
    const sig = resultSignature(result);
    if (entry.resultSig !== sig) {
      entry.resultSig = sig;
      changed = true;
    }
    entry.hasResult = true;
    entry.result = result;
  }
  const rawDuration = (context as { durationMs?: unknown } | undefined)?.durationMs ??
    (result as { durationMs?: unknown } | undefined)?.durationMs;
  if (typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0 &&
    entry.durationMs !== rawDuration) {
    entry.durationMs = rawDuration;
    changed = true;
  }
  // Timing seeds for expanded rows (see buildOpenedRow and
  // backfillRendererTiming): prefer Pi's own renderer stamps when present
  // (exact — e.g. a run observed in visible mode); otherwise stamp first
  // observed execution / final-or-error result. An entry first observed
  // at/after completion would otherwise stamp both at expand time and show
  // "Took 0.0s". A result alongside a fresh start means late observation
  // of a finished call, whose true start is unknowable — leave it unset
  // (no duration line beats a wrong one). Timestamps never poke: collapsed
  // rows do not show them.
  // Upgrade lattice (rank pi > history > fallback): rebuild renders land
  // before session_start fills the history map, so fallback stamps must
  // still upgrade when the true windows arrive — otherwise every history
  // row reads its age at reload. Backfilled values (see
  // backfillRendererTiming) compare equal to the entry and are skipped,
  // so laundered fallbacks can never pose as exact Pi stamps. Fallback
  // fills only the unset (never downgrades); Pi upgrades anything below
  // it; history upgrades fallback and renderer-stamped (src unset) values.
  const piState = context?.state as { startedAt?: unknown; endedAt?: unknown } | undefined;
  const hist = historyTimings.get(entry.id);
  if (entry.startedAt === undefined || entry.startedAtSrc !== "pi") {
    if (typeof piState?.startedAt === "number" &&
      (piState.startedAt !== entry.startedAt || entry.startedAtSrc !== "pi")) {
      entry.startedAt = piState.startedAt;
      entry.startedAtSrc = "pi";
      changed = true;
    } else if (entry.startedAt === undefined || entry.startedAtSrc === "fallback" || entry.startedAtSrc === undefined) {
      if (typeof hist?.startedAt === "number" &&
        (hist.startedAt !== entry.startedAt || entry.startedAtSrc !== "history")) {
        entry.startedAt = hist.startedAt;
        entry.startedAtSrc = "history";
        changed = true;
      } else if (entry.startedAt === undefined && flags.executionStarted && !entry.hasResult && result === undefined) {
        // No isPartial gate: stock stamps on the same guard, so a rebuilt
        // component reads ~zero in both — parity keeps the stamp. Only a
        // result-first observation leaves the start unset (no line beats a
        // negative one; see backfillRendererTiming's suppression).
        entry.startedAt = Date.now();
        entry.startedAtSrc = "fallback";
        changed = true;
      }
    }
  }
  // Mirror Pi's own guard (!isPartial || isError): streaming partials land
  // milliseconds after the start, and stamping them freezes every duration
  // near zero.
  // Pi's renderResult stamps endedAt with NO executionStarted gate (unlike
  // renderCall), so a history replay rendered in visible mode — the reload
  // window before the hidden setting applies — freezes every end at switch
  // time. Only a component that actually executed carries exact Pi stamps;
  // otherwise Pi values are replay artifacts ranked below history, and a
  // poisoned pi source heals to history on the next hidden render.
  const piLive = !!flags.executionStarted;
  if (entry.endedAtSrc === "pi" && !piLive) {
    // Drop the replay artifact before applying history/fallback; otherwise a
    // missing history window leaves the poisoned timestamp marked exact.
    entry.endedAt = undefined;
    entry.endedAtSrc = undefined;
    changed = true;
  }
  if (entry.endedAt === undefined || entry.endedAtSrc !== "pi" || !piLive) {
    if (piLive && typeof piState?.endedAt === "number" &&
      (piState.endedAt !== entry.endedAt || entry.endedAtSrc !== "pi")) {
      entry.endedAt = piState.endedAt;
      entry.endedAtSrc = "pi";
      changed = true;
    } else if (
      entry.endedAt === undefined ||
      entry.endedAtSrc === "fallback" ||
      entry.endedAtSrc === undefined ||
      !piLive
    ) {
      if (typeof hist?.endedAt === "number" &&
        (hist.endedAt !== entry.endedAt || entry.endedAtSrc !== "history")) {
        entry.endedAt = hist.endedAt;
        entry.endedAtSrc = "history";
        changed = true;
      } else if (entry.endedAt === undefined && result !== undefined && (!flags.isPartial || flags.isError)) {
        entry.endedAt = Date.now();
        entry.endedAtSrc = "fallback";
        changed = true;
      }
    }
  }
  if (changed) bumpRun(entry.runId);
  return changed;
}


/** The transcript is no longer being rebuilt: seal the run so live tools
 *  merge again, and start a fresh message sequence. */
export function endHistoryPhase(reason: string, seal = true): void {
  traceHistoryPhase = false;
  // `seal: false` closes the history phase without starting a new run: the
  // plan already left the run pointer where the live turn continues.
  if (seal) traceBoundary(reason);
  messageSeq++;
  visibleBumpSeq = -1;
}

/** A message began. `isKnownTool` tells foreign tool calls (custom/MCP) from
 *  ours; those render outside the trace and therefore split it. */
export function traceOnMessageStart(event: unknown): void {
  try {
    // Any lifecycle event means the transcript is no longer being rebuilt.
    traceHistoryPhase = false;
    const message = (event as { message?: { role?: string; display?: unknown } })?.message;
    const role = message?.role;
    if (role === "assistant") {
      messageSeq++;
    } else if (role !== "toolResult" && isVisibleMessage(role, message?.display)) {
      // toolResult messages are not transcript blocks: they render inside the
      // tool component that produced them, so they never split a run. Neither
      // do messages that render nothing at all.
      traceBoundary(`message:${role ?? "?"}`);
    }
  } catch {
    // Cosmetic only.
  }
}

/** Streaming update: a turn whose visible prose renders ABOVE its tool
 *  calls must start its own run, or merging would lift those rows above
 *  the content. Hidden thinking never splits: it renders as a one-line
 *  label that detach absorbs into the run, so consecutive think→tool
 *  turns merge into one block. Tool-only turns never split. Content that
 *  only follows the tools renders below the rows and changes nothing. */
export function traceOnMessageUpdate(event: unknown): void {
  try {
    // Guard first: this fires per streaming delta.
    if (visibleBumpSeq === messageSeq) return;
    const message = (event as { message?: unknown })?.message;
    if (!hasLeadingVisibleContent(message as { role?: unknown; content?: unknown })) return;
    visibleBumpSeq = messageSeq;
    traceSoftBoundary("leading-content");
  } catch {
    // Cosmetic only.
  }
}

/** Move the traced tools named by a length-truncated assistant message out
 *  of any run they share with earlier tools. Pi renders the truncation
 *  notice inside the assistant row, above this message's own tool
 *  components, so those rows belong in a block after it. Returns true when
 *  at least one traced tool was found (the message's tools still merge with
 *  later tool-only turns below the notice). */
function splitLengthTools(message: { content?: unknown }): boolean {
  const content = message.content;
  if (!Array.isArray(content)) return false;
  const ownIds: string[] = [];
  const seen = new Set<string>();
  for (const block of content) {
    const part = block as { type?: unknown; id?: unknown } | null | undefined;
    if (part?.type !== "toolCall" || typeof part.id !== "string" || !part.id) continue;
    if (seen.has(part.id) || !traceEntries.has(part.id)) continue;
    seen.add(part.id);
    ownIds.push(part.id);
  }
  if (ownIds.length === 0) return false;
  const ownSet = new Set(ownIds);
  const byRun = new Map<number, string[]>();
  for (const id of ownIds) {
    const entry = traceEntries.get(id)!;
    const ids = byRun.get(entry.runId) ?? [];
    ids.push(id);
    byRun.set(entry.runId, ids);
  }
  let target: number | undefined;
  for (const [oldRun, ids] of byRun) {
    const members = traceRuns.get(oldRun) ?? [];
    const shared = members.some((id) => !ownSet.has(id));
    if (!shared) {
      if (traceRunId === oldRun) target = oldRun;
      continue;
    }
    const runId = allocRunId();
    const moveSet = new Set(ids);
    const remaining = members.filter((id) => !moveSet.has(id));
    if (remaining.length > 0) traceRuns.set(oldRun, remaining);
    else traceRuns.delete(oldRun);
    if (remaining.length === 0) {
      traceOwnerPoke.delete(oldRun);
      runOpen.delete(oldRun);
    }
    for (const id of ids) traceEntries.get(id)!.runId = runId;
    traceRuns.set(runId, [...ids]);
    const first = traceEntries.get(ids[0]!);
    runTurnSeq.set(runId, Math.max(hardBoundarySeq, first?.turnSeq ?? 0));
    if (typeof first?.invalidate === "function") traceOwnerPoke.set(runId, first.invalidate);
    bumpRun(oldRun);
    bumpRun(runId);
    if (traceRunId === oldRun) target = runId;
  }
  if (target !== undefined) traceRunId = target;
  return true;
}

/** A finished assistant message whose stop line is visible (tool-less
 *  error/abort, or a length notice) is a transcript block, not a tool row:
 *  the next tool must start a fresh run below it. A length-truncated message
 *  with its own tool calls keeps those tools together below the notice. */
export function traceOnMessageEnd(event: unknown): void {
  try {
    const message = (event as { message?: { role?: unknown; stopReason?: unknown; content?: unknown } })?.message;
    if (!message || typeof message !== "object" || message.role !== "assistant") return;
    if (!hasAssistantStopNotice(message)) return;
    const stop = typeof message.stopReason === "string" && message.stopReason ? message.stopReason : "stop";
    if (stop === "length" && splitLengthTools(message)) {
      const at = traceRunId;
      boundaryReasons.push(`assistant-${stop}#${at}`);
      if (boundaryReasons.length > 8) boundaryReasons.shift();
      return;
    }
    traceBoundary(`assistant-${stop}`);
  } catch {
    // Cosmetic only.
  }
}

/** A tool started executing. Foreign tools (custom/MCP) render their own
 *  components, so a run must not span them. */
export function traceOnToolExecutionStart(event: unknown, isOwnTool: (name: string) => boolean): void {
  try {
    traceHistoryPhase = false;
    const name = (event as { toolName?: string })?.toolName;
    if (name && !isOwnTool(name)) traceBoundary(`foreign-tool:${name}`);
  } catch {
    // Cosmetic only.
  }
}
