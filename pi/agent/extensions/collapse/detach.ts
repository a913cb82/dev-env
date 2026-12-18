/** Detach-hiding of Pi thinking rows (collapse r27 experiment, now on by
 *  default; opt out with COLLAPSE_HIDE_THINKING=0).
 *
 * Pi's thinking row (spacer + label) is unconditional given visible thinking,
 * so the only way to merge thinking into our gapless tool block is to
 * detach the thinking from the transcript tree via the public removeChild
 * — no message edits, no patching, nothing persisted. Text-free messages
 * detach whole; mixed messages (visible prose plus hidden thinking) lose
 * only their thinking children while the prose row stays mounted.
 *
 * Safety comes from two rules. First, the SAFE predicate (isSafeToDetach in
 * logic.ts, a mirror of Pi's own updateContent): detach only when the
 * component renders nothing but hidden-thinking label rows. Second, the
 * fail-open coupling: our replacement preview row renders in the trace if
 * and only if the detach is confirmed for that message — a missed detach
 * degrades to the stock Pi row, never a duplicate.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MarkdownSlot } from "./line.js";
import { extractThinkingRuns, extractThinkingText, hasAssistantStopNotice, hasProseAfterThinking, hasProseBeforeThinking, hasThinkingText, hasVisibleText, isPartialSafeToDetach, isSafeToDetach, sessionContextEntries, thinkingPreview } from "./logic.js";
import { isDetachEnabled, isHiddenThinking } from "./settings.js";
import { clearPartialDetachedRow, findStreamingRow, hasVisibleProse, isCollapseManagedLabel, isThinkingRow, restoreThinkingLabel, setPartialDetachedRow, setRowLiveHosted, setStandaloneThinking, walkerTui } from "./labels.js";
import { isHiddenThinkingRegion, isSpacerLike } from "./tree.js";
import { bumpLiveState, bumpRun, registerRunClose, registerRunRemap, traceEntries, tracePokeOwner, traceRuns, isTurnCurrent, isRunOpen, joinRunId, plannedRunFor } from "./trace.js";

/** Full thinking texts by trace run id for the replacement rows (a run can
 *  host several thinking-only messages; each keeps its own preview row).
 *  Each entry carries its transcript anchor: the neighboring tool in the
 *  same run (before/after by toolCallId), so previews interleave with the
 *  tool rows instead of clustering at the top. Unanchored entries (blind
 *  trees, entry-order fallback) keep the legacy top position. */
export type ThinkingItem = {
  text: string;
  /** Stable identity of this block (message + run index). Re-detach refreshes
   *  the same item; two messages with identical thinking text stay two
   *  separate previews. */
  key?: string;
  /** Message identity prefix, used to drop every block of a message when Pi
   *  shows that row again. */
  sourceKey?: string;
  /** ToolCall ids of the owning message, for choosing a target run when a
   *  re-plan splits a run. */
  toolIds?: string[];
  before?: string;
  after?: string;
  /** Expanded in place: a click on this preview shows only this text. */
  open?: boolean;
  /** Own Markdown slot for the expanded view. Never reuse the item itself:
   *  its `text` IS the live text, and the slot's `text` cache field would
   *  then always compare equal, so the rendered Markdown never updated. */
  markdown?: MarkdownSlot;
  /** Provisional item while the row still streams (live detach). The token
   *  lets an update find/move this item across a run re-plan; it is dropped
   *  when the completed detach replaces the item. */
  live?: object;
  /** The thinking block is done because prose followed it even though the
   *  assistant message is still streaming. The preview stays hosted without
   *  claiming the run is active. */
  liveDone?: boolean;
  /** The thinking block's own wall-clock span: message start, and completion
   *  for a settled item. A run header times the whole block, so a thinking
   *  lead or tail is included, not just the tool rows. */
  startedAt?: number;
  endedAt?: number;
};
const runThinking = new Map<number, ThinkingItem[]>();

/** Live detach: a still-streaming thinking row is provisionally hosted by
 *  the run it will join. Its Pi row gets an empty hidden label (so it renders
 *  no separate line) while the run's trace renders the live preview. The
 *  completed detach replaces the provisional item; any failure restores the
 *  row label (fail-open). */
type LiveThinking = {
  row: object;
  token: object;
  runId: number;
  text: string;
  /** Stable identity of this block (message + run index). Re-detach refreshes
   *  the same item; two messages with identical thinking text stay two
   *  separate previews. */
  key?: string;
  /** Message identity prefix, used to drop every block of a message when Pi
   *  shows that row again. */
  sourceKey?: string;
  /** ToolCall ids of the owning message, for choosing a target run when a
   *  re-plan splits a run. */
  toolIds?: string[];
  before?: string;
  after?: string;
};
let liveThinkingByRow = new WeakMap<object, LiveThinking>();
const liveThinkingRows = new Set<object>();
/** Token -> item, so a streaming delta does not scan every historical
 *  thinking in runThinking (the old linear scan grew with the transcript). */
let liveItemByToken = new Map<object, { runId: number; item: ThinkingItem }>();
/** Per-run text revision, included in an OPEN run's paint signature so the
 *  growing preview repaints without bumping every other run's view. */
const liveThinkingRevisions = new Map<number, number>();

export function liveThinkingRevision(runId: number): number {
  return liveThinkingRevisions.get(runId) ?? 0;
}

/** Run ids with a confirmed detach: the ONLY gate for the preview row. */
const hiddenRuns = new Set<number>();

let messageIds = new WeakMap<object, number>();
let nextMessageId = 1;

function messageToken(message: unknown): string | undefined {
  try {
    if (!message || typeof message !== "object") return undefined;
    let id = messageIds.get(message);
    if (id === undefined) {
      id = nextMessageId++;
      messageIds.set(message, id);
    }
    return `m${id}`;
  } catch {
    return undefined;
  }
}

function itemKey(message: unknown, runIndex: number): string | undefined {
  const source = messageToken(message);
  return source === undefined ? undefined : `${source}:${runIndex}`;
}

function toolIdsOfMessage(message: unknown): string[] {
  const out: string[] = [];
  try {
    const content = (message as { content?: unknown })?.content;
    if (!Array.isArray(content)) return out;
    for (const block of content) {
      const part = block as { type?: unknown; id?: unknown } | null | undefined;
      if (part?.type === "toolCall" && typeof part.id === "string") out.push(part.id);
    }
  } catch {
    // Structural miss: no ids.
  }
  return out;
}

/** Does the row still carry a visible hidden-thinking child? Used to
 *  invalidate stashed previews when Pi re-added the stock label. */
function hasHiddenThinkingKid(row: unknown): boolean {
  try {
    const container = (row as { contentContainer?: { children?: unknown[] } })?.contentContainer;
    if (!container || !Array.isArray(container.children)) return false;
    return container.children.some((node) => isHiddenThinkingRegion(node));
  } catch {
    return false;
  }
}

function removeStashedAt(runId: number, index: number): ThinkingItem | undefined {
  const items = runThinking.get(runId);
  if (!items || index < 0 || index >= items.length) return undefined;
  const [item] = items.splice(index, 1);
  if (item?.live) {
    const hit = liveItemByToken.get(item.live);
    // Only forget the token mapping when it still points at this item; a
    // moved live item re-registers its token under the new run.
    if (hit?.item === item) liveItemByToken.delete(item.live);
  }
  if (items.length === 0) {
    runThinking.delete(runId);
    hiddenRuns.delete(runId);
  }
  bumpRun(runId);
  tracePokeOwner(runId);
  return item;
}

/** Drop stashed previews for one message (or matching text when no message
 *  identity is available) and bump/poke the touched owner. */
function dropStashedItem(runId: number, text: string, message?: unknown): void {
  const items = runThinking.get(runId);
  if (!items) return;
  const source = messageToken(message);
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at]!;
    const match = source !== undefined
      ? item.sourceKey === source || (item.key !== undefined && item.key.startsWith(`${source}:`))
      : item.text === text;
    if (match) removeStashedAt(runId, at);
  }
}

/** Drop this message's previews from every run (used when a row fails open). */
function dropStashedForMessage(message: unknown, text: string): void {
  for (const runId of [...runThinking.keys()]) dropStashedItem(runId, text, message);
}

/** Skip reasons for the last pass (see detachDiag): pinpoints why rows
 *  stay mounted instead of guessing. */
type SkipReasons = {
  role: number;
  nohome: number;
  unsafe: number;
  empty: number;
  parent: number;
  remove: number;
  streaming: number;
  ownprose: number;
  prosebefore: number;
};
const newSkipReasons = (): SkipReasons => ({
  role: 0, nohome: 0, unsafe: 0, empty: 0, parent: 0, remove: 0, streaming: 0, ownprose: 0, prosebefore: 0,
});

/** Thinking-toggle children (Pi wraps each hidden-thinking label in a
 *  MouseRegion) whose inner text carries our label: exactly the children
 *  a partial detach may remove. Structural match only — no Pi imports. */
function hiddenLabelKids(row: unknown): unknown[] {
  const kids: unknown[] = [];
  try {
    const container = (row as { contentContainer?: { children?: unknown[] } })?.contentContainer;
    if (!container || !Array.isArray(container.children)) return kids;
    for (const node of container.children) {
      if (isHiddenThinkingRegion(node)) kids.push(node);
    }
  } catch {
    // Structural miss: no kids, caller skips.
  }
  return kids;
}

/** Last session manager seen (session_start); the poller has no ctx. */
let lastSessionManager: any = undefined;

/** Last pass summary for /collapse: walked rows, tools seen, outcomes. */
let lastDetachDiag = "no pass yet";
let lastDetachError: string | undefined;
export function detachDiag(): string {
  return lastDetachError ? `${lastDetachDiag} err=${lastDetachError}` : lastDetachDiag;
}

export function resetDetachState(): void {
  messageIds = new WeakMap<object, number>();
  nextMessageId = 1;
  runThinking.clear();
  hiddenRuns.clear();
  liveThinkingByRow = new WeakMap<object, LiveThinking>();
  liveThinkingRows.clear();
  liveItemByToken.clear();
  liveThinkingRevisions.clear();
  lastSessionManager = undefined;
  lastDetachDiag = "no pass yet";
  lastDetachError = undefined;
  bumpLiveState();
}

/** Drop state for runs that no longer exist in the current branch. Called
 *  at session_start after the branch plan is applied: keeping thinking text
 *  and hidden flags for a previous session only grows the process. */
export function pruneDetachState(validRunIds: ReadonlySet<number>): void {
  try {
    for (const runId of [...runThinking.keys()]) {
      if (!validRunIds.has(runId)) runThinking.delete(runId);
    }
    for (const runId of [...hiddenRuns]) {
      if (!validRunIds.has(runId)) hiddenRuns.delete(runId);
    }
    for (const runId of [...liveThinkingRevisions.keys()]) {
      if (!validRunIds.has(runId)) liveThinkingRevisions.delete(runId);
    }
    for (const row of [...liveThinkingRows]) {
      const info = liveThinkingByRow.get(row);
      if (info && !validRunIds.has(info.runId)) removeLiveThinking(row);
    }
    for (const [token, hit] of [...liveItemByToken]) {
      if (!validRunIds.has(hit.runId)) liveItemByToken.delete(token);
    }
    bumpLiveState();
  } catch {
    // Cosmetic only: a stale entry can never crash a render.
  }
}

export function noteSessionManager(sm: unknown): void {
  if (sm) lastSessionManager = sm;
}

/** Move stashed thinking state when trace reassigns run ids (history
 *  re-plan). Each item follows the split target that actually owns its
 *  anchor/tool; identical-key items refresh in place; dead runs and their
 *  live tokens are pruned. Every touched owner is bumped and poked so a
 *  stale header count/preview cannot survive the move. */
function targetRunForItem(item: ThinkingItem, targets: number[]): number {
  for (const id of [item.before, item.after]) {
    if (id === undefined) continue;
    const runId = traceEntries.get(id)?.runId;
    if (runId !== undefined && targets.includes(runId)) return runId;
  }
  if (item.toolIds && item.toolIds.length > 0) {
    for (const target of targets) {
      const ids = traceRuns.get(target);
      if (ids && ids.some((id) => item.toolIds!.includes(id))) return target;
    }
  }
  return targets[0]!;
}

function remapRunState(oldToNew: Map<number, number[]>): void {
  try {
    const tokenTarget = new Map<object, number>();
    const touched = new Set<number>();
    for (const [oldId, targets] of oldToNew) {
      if (targets.length === 1 && targets[0] === oldId) continue;
      const items = runThinking.get(oldId);
      const hadHidden = hiddenRuns.delete(oldId);
      runThinking.delete(oldId);
      if (!items || items.length === 0) continue;
      if (targets.length === 0) {
        for (const item of items) {
          if (item.live) liveItemByToken.delete(item.live);
        }
        continue;
      }
      const groups = new Map<number, ThinkingItem[]>();
      for (const item of items) {
        const target = targetRunForItem(item, targets);
        const bucket = groups.get(target) ?? [];
        bucket.push(item);
        groups.set(target, bucket);
        if (item.live) tokenTarget.set(item.live, target);
      }
      for (const [target, moved] of groups) {
        const existing = runThinking.get(target) ?? [];
        for (const item of moved) {
          const same = item.key !== undefined
            ? existing.find((candidate) => candidate.key === item.key)
            : undefined;
          if (same) {
            // Same block refreshed in place: keep its expansion state and
            // any Markdown slot, refresh anchors/timing.
            if (item.open) same.open = true;
            if (item.before !== undefined) same.before = item.before;
            if (item.after !== undefined) same.after = item.after;
            if (item.text) same.text = item.text;
            if (item.startedAt !== undefined) same.startedAt = item.startedAt;
            if (item.endedAt !== undefined) same.endedAt = item.endedAt;
            if (item.live && !same.live) {
              same.live = item.live;
              liveItemByToken.set(item.live, { runId: target, item: same });
            }
          } else {
            existing.push(item);
            if (item.live) liveItemByToken.set(item.live, { runId: target, item });
          }
        }
        runThinking.set(target, existing);
        if (hadHidden || hiddenRuns.has(target)) hiddenRuns.add(target);
        touched.add(target);
      }
    }
    for (const row of liveThinkingRows) {
      const info = liveThinkingByRow.get(row);
      if (!info) continue;
      const targets = oldToNew.get(info.runId);
      if (!targets || targets.length === 0) continue;
      info.runId = tokenTarget.get(info.token) ?? targets[0]!;
    }
    const movedRevisions = new Map<number, number>();
    for (const [oldId, targets] of oldToNew) {
      const revision = liveThinkingRevisions.get(oldId);
      if (revision === undefined) continue;
      liveThinkingRevisions.delete(oldId);
      for (const target of targets) {
        if (target === oldId) {
          liveThinkingRevisions.set(oldId, revision);
          continue;
        }
        movedRevisions.set(target, (movedRevisions.get(target) ?? 0) + revision);
      }
    }
    for (const [runId, revision] of movedRevisions) {
      liveThinkingRevisions.set(runId, (liveThinkingRevisions.get(runId) ?? 0) + revision);
      touched.add(runId);
    }
    for (const runId of [...touched]) {
      if (!traceRuns.has(runId)) continue;
      bumpRun(runId);
      tracePokeOwner(runId);
    }
    // Runs the re-plan dropped entirely must not keep preview gates alive.
    for (const runId of [...runThinking.keys()]) {
      if (traceRuns.has(runId)) continue;
      for (const item of runThinking.get(runId) ?? []) {
        if (item.live) liveItemByToken.delete(item.live);
      }
      runThinking.delete(runId);
      hiddenRuns.delete(runId);
      tracePokeOwner(runId);
    }
  } catch {
    // Cosmetic only: a missed remap degrades to the stock row, never a throw.
  }
}
registerRunRemap(remapRunState);

/** Closing a run returns every hosted thinking preview to its one-line form;
 *  the run-open toggle is the only place that knows the user closed it. */
registerRunClose((runId) => {
  for (const item of runThinking.get(runId) ?? []) item.open = false;
});

/** Runs whose replacement preview row may render (fail-open gate). */
export function isRunHidden(runId: number): boolean {
  return hiddenRuns.has(runId);
}

/** Stashed thinkings with their transcript anchors (see runThinking). */
const EMPTY_THINKING: ThinkingItem[] = [];
export function runThinkingItems(runId: number): ThinkingItem[] {
  // Read-only view: every caller (paint/header/threshold) iterates it. The
  // old copy allocated once per frame per run for no benefit.
  return runThinking.get(runId) ?? EMPTY_THINKING;
}

export function runThinkingCount(runId: number): number {
  return runThinking.get(runId)?.length ?? 0;
}

/** Full stashed thinking text for a tool (diagnostics; follows run merges). */
export function runThinkingForTool(toolCallId: string): string | undefined {
  const entry = traceEntries.get(toolCallId);
  if (!entry) return undefined;
  const items = runThinking.get(entry.runId);
  if (!items || items.length === 0) return undefined;
  return items.map((item) => item.text).join("\n\n");
}

/** Inclusive thinking span of a run: earliest message start to latest
 *  completion. A live item has no end yet, so the header times it to now. */
export function runThinkingSpan(runId: number): { startedAt?: number; endedAt?: number } {
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  for (const item of runThinking.get(runId) ?? []) {
    if (typeof item.startedAt === "number") {
      startedAt = startedAt === undefined ? item.startedAt : Math.min(startedAt, item.startedAt);
    }
    if (typeof item.endedAt === "number") {
      endedAt = endedAt === undefined ? item.endedAt : Math.max(endedAt, item.endedAt);
    }
  }
  return { startedAt, endedAt };
}

/** A provisional thinking is still streaming AND still thinking: once its
 *  own toolCall is visible (traced), the thinking is done — the tool's own
 *  wheel carries the live signal, so the preview settles to the rail.
 *  A `before` anchor naming a tool that is not traced yet (predicted future
 *  host) still spins: the tool has not mounted, so nothing else shows the
 *  activity. */
export function isSpinningLiveItem(item: ThinkingItem): boolean {
  return item.live !== undefined && item.liveDone !== true &&
    (item.before === undefined || !traceEntries.has(item.before));
}

/** A still-thinking preview keeps its run active even when every tool in it
 *  has already settled. A thinking that already grew its own (traced) tool
 *  is done: the tool row spins, the preview does not. */
export function runThinkingLive(runId: number): boolean {
  return (runThinking.get(runId) ?? []).some(isSpinningLiveItem);
}

/** Runs with a still-thinking preview, for the header wheel and the 80ms
 *  breather. A thinking that already grew its own (traced) tool is done:
 *  the tool row spins, the preview does not. */
export function liveThinkingRunIds(): number[] {
  const out: number[] = [];
  for (const [runId, items] of runThinking) {
    if (items.some(isSpinningLiveItem)) out.push(runId);
  }
  return out;
}

export function hiddenRunCount(): number {
  return hiddenRuns.size;
}

function entriesOf(sm: unknown): Array<{ id?: string; message?: unknown }> {
  return sessionContextEntries(sm) as Array<{ id?: string; message?: unknown }>;
}

/** Transcript order walk: thinking rows plus the tool components that own
 *  trace runs. Thinking-only messages carry no toolCall, so a bare
 *  `hostRunFor` cannot place them; the nearest tool run in transcript order
 *  (next preferred — thinking usually precedes the tools it informs — else
 *  previous) hosts them instead. A transcript with no tools at all hosts
 *  nothing and stays stock. */
type OrderedItem =
  | { kind: "thinking"; parent: { removeChild?(c: unknown): void } | undefined; row: any }
  | { kind: "tool"; runId: number; toolCallId: string }
  | { kind: "visible" };

function collectOrdered(
  node: unknown,
  parent: { removeChild?(c: unknown): void } | undefined,
  out: OrderedItem[],
  toolPos?: Map<string, number>,
): void {
  if (!node || typeof node !== "object") return;
  // Transcript order inside a row is thinking first, then prose, then the
  // tool components (Pi mounts those after the whole row). Pushing the
  // prose marker first made a mixed row's own marker look like a boundary
  // between an earlier tool and its thinking, so a thinking that arrived
  // AFTER the tools could not attach backward and stood alone instead.
  const stopNotice = hasAssistantStopNotice(
    (node as { lastMessage?: { content?: unknown; stopReason?: unknown } | null }).lastMessage,
  );
  if (isThinkingRow(node)) {
    out.push({ kind: "thinking", parent, row: node });
    if (hasVisibleProse(node) || stopNotice) out.push({ kind: "visible" });
    return;
  }
  // Prose-only rows (and visible stop lines) are boundaries for everything
  // around them.
  if (hasVisibleProse(node) || stopNotice) out.push({ kind: "visible" });
  // The extension's own run containers: tagged with the run's toolCallIds
  // (they expose no toolCallId of their own). Every id shares the
  // container's index — neighbors and anchors only need the position.
  const traceIds = (node as { traceToolIds?: unknown }).traceToolIds;
  if (Array.isArray(traceIds)) {
    for (const id of traceIds) {
      if (typeof id !== "string") continue;
      const runId = traceEntries.get(id)?.runId;
      if (runId === undefined) continue;
      toolPos?.set(id, out.length);
      out.push({ kind: "tool", runId, toolCallId: id });
    }
    return;
  }
  const toolCallId = (node as { toolCallId?: unknown }).toolCallId;
  if (typeof toolCallId === "string") {
    const runId = traceEntries.get(toolCallId)?.runId;
    if (runId !== undefined) {
      toolPos?.set(toolCallId, out.length);
      out.push({ kind: "tool", runId, toolCallId });
      return;
    }
  }
  const children = (node as { children?: unknown }).children;
  if (Array.isArray(children)) {
    const self = node as { removeChild?(c: unknown): void };
    const nextParent = typeof self.removeChild === "function" ? self : undefined;
    for (const child of children) collectOrdered(child, nextParent, out, toolPos);
  }
}

function hostRunFor(message: {
  content?: Array<{ type?: string; id?: unknown }>;
}): number | undefined {
  if (!Array.isArray(message?.content)) return undefined;
  for (const block of message.content) {
    if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
    const runId = traceEntries.get(block.id)?.runId;
    if (runId !== undefined) return runId;
  }
  return undefined;
}

/** True when this message carries a tool call that belongs to `runId`. */
function ownsToolInRun(message: unknown, runId: number): boolean {
  try {
    const content = (message as { content?: Array<{ type?: string; id?: string }> })?.content;
    if (!Array.isArray(content)) return false;
    for (const block of content) {
      if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
      if (traceEntries.get(block.id)?.runId === runId) return true;
    }
  } catch {
    // Structural miss: treat as not owned (the segment gate still applies).
  }
  return false;
}

function messageVisibleToUser(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const role = (message as { role?: unknown }).role;
  if (role === "user") return true;
  if (role === "assistant") {
    return hasVisibleText((message as { content?: unknown }).content) ||
      hasAssistantStopNotice(message as { content?: unknown; stopReason?: unknown });
  }
  return false;
}

/** The thinking message's own span. Pi stamps the assistant message at
 *  generation start and records `durationMs` at completion; a streaming
 *  message only has the start, so the caller times it to now. */
function thinkingTiming(message: unknown): { startedAt?: number; endedAt?: number } {
  const msg = message as { timestamp?: unknown; durationMs?: unknown; stopReason?: unknown } | undefined;
  if (!msg || typeof msg !== "object") return {};
  const startedAt = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
    ? msg.timestamp
    : undefined;
  if (startedAt === undefined) return {};
  if (msg.stopReason == null || msg.stopReason === "pending") return { startedAt };
  const duration = typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs)
    ? Math.max(0, msg.durationMs)
    : undefined;
  // No duration recorded (legacy/restored transcript): leave the end
  // unset. Stamping Date.now() made a 45-minute-old message show its age
  // as thinking duration; standaloneInfo already refuses to do that.
  return duration === undefined ? { startedAt } : { startedAt, endedAt: startedAt + duration };
}

/** A persisted visible block after the newest tool. Live messages are not
 *  persisted yet; a prose-only assistant (or a user message) is, and vetoes
 *  a backward attach across it. */
function visibleAfterTool(toolCallId: string): boolean {
  const entries = entriesOf(lastSessionManager);
  let at = -1;
  for (let i = 0; i < entries.length; i++) {
    const content = (entries[i] as { message?: { content?: unknown } })?.message?.content;
    if (!Array.isArray(content)) continue;
    if (content.some((block) => {
      const part = block as { type?: unknown; id?: unknown } | null | undefined;
      return part?.type === "toolCall" && part.id === toolCallId;
    })) {
      at = i;
      break;
    }
  }
  if (at < 0) return false;
  for (let k = at + 1; k < entries.length; k++) {
    const entry = entries[k] as { message?: unknown; type?: unknown; display?: unknown };
    if (messageVisibleToUser(entry?.message)) return true;
    if (entry?.type === "custom_message" && entry.display !== false) return true;
  }
  return false;
}

/** Newest tool run in insertion order (runs are appended as they render). */
function newestRunInfo(): { runId: number; toolCallId: string } | undefined {
  let out: { runId: number; toolCallId: string } | undefined;
  for (const [runId, ids] of traceRuns) {
    if (!ids.length) continue;
    const toolCallId = ids[ids.length - 1];
    if (toolCallId) out = { runId, toolCallId };
  }
  return out;
}

/** First tool in the streaming message's own content, once its component
 *  has rendered. The thinking is above all own tools (Pi mounts them after
 *  the whole row), so the first id is the right anchor. */
function ownToolRun(message: unknown): { runId: number; toolCallId: string } | undefined {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    const part = block as { type?: unknown; id?: unknown } | null | undefined;
    if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
    const entry = traceEntries.get(part.id);
    if (entry) return { runId: entry.runId, toolCallId: part.id };
  }
  return undefined;
}

/** First toolCall id in the message that has no trace entry yet: the tool
 *  arrived in this same delta but its component has not mounted (Pi's UI
 *  listener runs after the extension handler). The tool will join the
 *  planned run or the current join pointer, so host there now instead of
 *  leaving the thinking outside until the next tick. */
function futureOwnTool(message: unknown): { runId: number; toolCallId: string } | undefined {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    const part = block as { type?: unknown; id?: unknown } | null | undefined;
    if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
    if (traceEntries.has(part.id)) continue;
    return { runId: plannedRunFor(part.id) ?? joinRunId(), toolCallId: part.id };
  }
  return undefined;
}

function findLiveItem(token: object): { runId: number; index: number; item: ThinkingItem } | undefined {
  const hit = liveItemByToken.get(token);
  if (!hit) return undefined;
  const index = runThinking.get(hit.runId)?.indexOf(hit.item) ?? -1;
  if (index < 0) {
    liveItemByToken.delete(token);
    return undefined;
  }
  return { runId: hit.runId, index, item: hit.item };
}

function bumpLive(runId: number, headerChanged = false): void {
  liveThinkingRevisions.set(runId, (liveThinkingRevisions.get(runId) ?? 0) + 1);
  // A closed run only shows the count; a text-only delta does not move it.
  // An open run renders the growing preview, so it repaints every delta.
  if (headerChanged) bumpRun(runId);
  if (headerChanged || isRunOpen(runId)) tracePokeOwner(runId);
}

function removeLiveItem(info: LiveThinking): void {
  const found = findLiveItem(info.token);
  if (found) {
    const items = runThinking.get(found.runId);
    if (items) {
      items.splice(found.index, 1);
      liveItemByToken.delete(info.token);
      if (items.length === 0) {
        runThinking.delete(found.runId);
        hiddenRuns.delete(found.runId);
      }
      bumpLive(found.runId, true);
    }
  }
}

/** Forget the live state for a row without touching its stashed item. The
 *  completed detach owns the item from here on. */
function forgetLiveRow(row: object): void {
  const info = liveThinkingByRow.get(row);
  if (info) removeLiveItem(info);
  liveThinkingByRow.delete(row);
  liveThinkingRows.delete(row);
  setRowLiveHosted(row, false);
}

function removeLiveThinking(row: object): void {
  forgetLiveRow(row);
}

/** Restore every hosted row (visibility flip, opt-out, reset, reload). */
export function cleanupLiveHosts(pi: ExtensionAPI): void {
  if (liveThinkingRows.size === 0) return;
  const hidden = isHiddenThinking(pi);
  for (const row of [...liveThinkingRows]) {
    removeLiveThinking(row);
    // Visible thinking renders stock content, not a hidden label: leave the
    // row untouched when collapse is off.
    if (hidden) restoreThinkingLabel(row, pi);
  }
}

function upsertLiveThinking(
  row: object,
  host: { runId: number; before?: string; after?: string },
  text: string,
  message?: unknown,
  done = false,
): void {
  const timing = thinkingTiming(message ?? (row as { lastMessage?: unknown }).lastMessage);
  let info = liveThinkingByRow.get(row);
  const isNewRow = !info;
  if (!info) {
    info = { row, token: {}, runId: host.runId, text, before: host.before, after: host.after };
    liveThinkingByRow.set(row, info);
    liveThinkingRows.add(row);
  } else if (info.runId !== host.runId) {
    removeLiveItem(info);
    info.runId = host.runId;
  }
  info.text = text;
  info.before = host.before;
  info.after = host.after;
  const found = findLiveItem(info.token);
  let added = false;
  let moved = false;
  let spinChanged = false;
  if (found) {
    const wasSpinning = isSpinningLiveItem(found.item);
    found.item.text = text;
    found.item.before = host.before;
    found.item.after = host.after;
    found.item.startedAt = timing.startedAt;
    found.item.endedAt = timing.endedAt;
    if (done) found.item.liveDone = true;
    else delete found.item.liveDone;
    if (found.runId !== host.runId) {
      // A re-plan moved the item's run without touching this token.
      moved = true;
      const items = runThinking.get(found.runId);
      if (items) {
        items.splice(found.index, 1);
        if (items.length === 0) {
          runThinking.delete(found.runId);
          hiddenRuns.delete(found.runId);
        }
      }
      const target = runThinking.get(host.runId) ?? [];
      target.push(found.item);
      runThinking.set(host.runId, target);
      liveItemByToken.set(info.token, { runId: host.runId, item: found.item });
      bumpLive(found.runId, true);
    }
    spinChanged = wasSpinning !== isSpinningLiveItem(found.item);
  } else {
    added = true;
    const target = runThinking.get(host.runId) ?? [];
    const item: ThinkingItem = {
      text, before: host.before, after: host.after, live: info.token,
      ...(done ? { liveDone: true } : {}), ...timing,
    };
    target.push(item);
    runThinking.set(host.runId, target);
    liveItemByToken.set(info.token, { runId: host.runId, item });
  }
  const newlyHidden = !hiddenRuns.has(host.runId);
  hiddenRuns.add(host.runId);
  bumpLive(host.runId, newlyHidden || isNewRow || added || moved || spinChanged);
  setRowLiveHosted(row, true);
  // A streaming row was marked standalone while it had no host; the run
  // owns it now, so its block label must not linger behind the open rows.
  // Event ordering can leave the row and the event on different message
  // objects; clear both so a later reopen cannot resurrect the block.
  setStandaloneThinking((row as { lastMessage?: unknown }).lastMessage, false);
  if (message !== undefined) setStandaloneThinking(message, false);
  if ((row as { hiddenThinkingLabel?: unknown }).hiddenThinkingLabel !== "") {
    try {
      (row as { setHiddenThinkingLabel: (label: string) => void }).setHiddenThinkingLabel("");
    } catch {
      // The next delta retries; fail-open keeps the stock row.
    }
  }
}

/** Update the live host for one streaming thinking row. Cheap enough for
 *  every delta: message content, the newest run id, and the set of live
 *  rows — no tree walk. Returns 1 when the row is hosted. */
export function reconcileLiveThinking(pi: ExtensionAPI, message?: unknown): number {
  try {
    // Text-only deltas have no live thinking to host; avoid both the settings
    // clone and the row scan that r89 removed from this per-token path. With
    // no live hosts there is nothing to clean up, so visibility can be
    // skipped until a thinking delta actually needs it.
    if (message != null && !hasThinkingText(message) && liveThinkingRows.size === 0) return 0;
    if (!isHiddenThinking(pi) || !isDetachEnabled()) {
      cleanupLiveHosts(pi);
      return 0;
    }
    if (message != null && !hasThinkingText(message)) return 0;
    const row = findStreamingRow(message);
    if (!row || !isThinkingRow(row)) return 0;
    const msg = (message ?? row.lastMessage) as { role?: unknown; stopReason?: unknown };
    if (!msg || msg.role !== "assistant") return 0;
    const streaming = (row as { isStreaming?: unknown }).isStreaming === true ||
      msg.stopReason == null || msg.stopReason === "pending";
    const existing = liveThinkingByRow.get(row);
    if (!streaming) {
      if (existing) {
        removeLiveThinking(row);
        restoreThinkingLabel(row, pi);
      }
      return 0;
    }
    const proseAfter = hasProseAfterThinking(msg);
    const visible = hasVisibleText((msg as { content?: unknown } | undefined)?.content);
    // A mixed streaming row only stays hosted when its thinking is followed
    // by prose (the answer began; the thinking is done). Prose before the
    // thinking still renders a standalone block above it; fail open there.
    if (visible && (!proseAfter || hasProseBeforeThinking(msg))) {
      if (existing) {
        removeLiveThinking(row);
        restoreThinkingLabel(row, pi);
      }
      return 0;
    }
    const mixedProse = visible && proseAfter;
    if (!hasThinkingText(msg)) {
      if (existing) {
        removeLiveThinking(row);
        restoreThinkingLabel(row, pi);
      }
      return 0;
    }
    const text = extractThinkingText(msg)!;
    const own = ownToolRun(msg);
    const future = own ? undefined : futureOwnTool(msg);
    if (existing) {
      // Same row, still streaming: no transcript scan. Keep the host stable
      // until the message grows its own tool; that tool's run is the only
      // thing that can move the preview. A same-delta toolCall whose
      // component has not mounted yet already names the future run, so
      // move there now instead of lingering outside until a tick.
      let host: { runId: number; before?: string; after?: string } = { runId: existing.runId, before: existing.before, after: existing.after };
      if (own && (existing.runId !== own.runId || existing.before !== own.toolCallId)) {
        host = { runId: own.runId, before: own.toolCallId };
      } else if (future && (existing.runId !== future.runId || existing.before !== future.toolCallId)) {
        host = { runId: future.runId, before: future.toolCallId };
      }
      if (!own && !future && !isTurnCurrent(existing.runId)) {
        removeLiveThinking(row);
        restoreThinkingLabel(row, pi);
        return 0;
      }
      upsertLiveThinking(row, host, text, msg, mixedProse);
      return 1;
    }
    let host: { runId: number; before?: string; after?: string } | undefined;
    if (own) {
      host = { runId: own.runId, before: own.toolCallId };
    } else if (future) {
      host = { runId: future.runId, before: future.toolCallId };
    } else {
      const prev = newestRunInfo();
      if (prev && isTurnCurrent(prev.runId) && !visibleAfterTool(prev.toolCallId)) {
        host = { runId: prev.runId, after: prev.toolCallId };
      }
    }
    if (!host) {
      return 0;
    }
    upsertLiveThinking(row, host, text, msg, mixedProse);
    return 1;
  } catch {
    // Fail-open: the row keeps its own line; the completed pass retries.
    return 0;
  }
}

type ToolRef = { runId: number; toolCallId: string };

interface DetachIndex {
  entryList: Array<{ id?: string; message?: unknown }>;
  byMessage: Map<unknown, { id?: string }>;
  entryIndex: Map<unknown, number>;
  toolEntryIdx: Map<string, number>;
  ordered: OrderedItem[];
  toolPos: Map<string, number>;
  nextTool: (ToolRef | undefined)[];
  /** Prefix count of visible/boundary entries, built lazily on the first
   *  segment check instead of scanning ranges for every thinking row. */
  boundaryPrefix?: number[];
}

/** Whether an entry message is visible to the user: a run boundary.
 *  Mirrors planToolRuns (user / visible custom break runs) plus assistant
 *  prose — a thinking-only message never does. */
function isEntryVisible(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const role = (message as { role?: unknown }).role;
  if (role === "user") return true;
  if (role === "assistant") {
    return hasVisibleText((message as { content?: unknown }).content) ||
      hasAssistantStopNotice(message as { content?: unknown; stopReason?: unknown });
  }
  return false;
}

function isCustomEntryVisible(entry: unknown): boolean {
  return !!entry && typeof entry === "object" &&
    (entry as { type?: unknown }).type === "custom_message" &&
    (entry as { display?: unknown }).display !== false;
}

/** Build the transcript and mounted-tree indexes used by one pass. */
function buildDetachIndex(tui: unknown, sessionManager: unknown): DetachIndex {
  const entryList = entriesOf(sessionManager);
  const byMessage = new Map<unknown, { id?: string }>();
  const entryIndex = new Map<unknown, number>();
  // toolCall id -> entry index of the message carrying it, for the segment
  // gate below. One pass over the entry list (it can be thousands long).
  const toolEntryIdx = new Map<string, number>();
  for (let index = 0; index < entryList.length; index++) {
    const entry = entryList[index];
    if (!entry || typeof entry !== "object") continue;
    let message: unknown;
    if ("message" in entry) {
      message = (entry as { message?: unknown }).message;
      byMessage.set(message, entry as { id?: string });
      if (!entryIndex.has(message)) entryIndex.set(message, index);
    }
    const content = (message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const id = (block as { type?: unknown; id?: unknown })?.type === "toolCall"
        ? (block as { id?: unknown }).id
        : undefined;
      if (typeof id === "string") toolEntryIdx.set(id, index);
    }
  }
  const ordered: OrderedItem[] = [];
  // Mounted tool positions: the live segment gate (tree order decides while
  // entries are still landing). Entry order covers the rest.
  const toolPos = new Map<string, number>();
  collectOrdered(tui, undefined, ordered, toolPos);
  // Nearest tool run per position: next preferred (thinking usually precedes
  // the tools it informs), else previous. Tool ids ride along so stashed
  // thinkings anchor to their transcript neighbors.
  const nextTool: (ToolRef | undefined)[] = new Array(ordered.length);
  let next: ToolRef | undefined;
  for (let i = ordered.length - 1; i >= 0; i--) {
    nextTool[i] = next;
    const item = ordered[i];
    if (item.kind === "tool") next = { runId: item.runId, toolCallId: item.toolCallId };
  }
  return { entryList, byMessage, entryIndex, toolEntryIdx, ordered, toolPos, nextTool };
}

/** Prefix count of transcript entries that split a segment (visible
 *  messages and visible custom rows). Built once per pass on first use. */
function boundaryPrefix(index: DetachIndex): number[] {
  if (index.boundaryPrefix) return index.boundaryPrefix;
  const prefix = new Array<number>(index.entryList.length + 1);
  let count = 0;
  for (let i = 0; i < index.entryList.length; i++) {
    prefix[i] = count;
    const entry = index.entryList[i] as { message?: unknown } | undefined;
    if (isEntryVisible(entry?.message) || isCustomEntryVisible(entry)) count++;
  }
  prefix[index.entryList.length] = count;
  index.boundaryPrefix = prefix;
  return prefix;
}

/** Segment gate: a thinking attaches only within its own visible segment —
 *  never across a user message, agent prose, or visible custom block.
 *  Mounted tree order and entry order EACH veto: trees hold the live rows
 *  entries have not landed yet, entries hold the settled rows no longer
 *  mounted. Fully unknown positions allow (the settled pass re-checks once
 *  entries land). */
function segmentClear(index: DetachIndex, thinkIdx: number, thinkMsg: unknown, toolCallId: string): boolean {
  const mountedAt = index.toolPos.get(toolCallId);
  if (mountedAt !== undefined) {
    const lo = Math.min(thinkIdx, mountedAt), hi = Math.max(thinkIdx, mountedAt);
    for (let k = lo + 1; k < hi; k++) {
      if (index.ordered[k]!.kind === "visible") return false;
    }
  }
  const ti = index.entryIndex.get(thinkMsg);
  const ci = index.toolEntryIdx.get(toolCallId);
  // Forward attach = the tool comes at or after the thinking's message.
  const forward = mountedAt !== undefined ? mountedAt >= thinkIdx : (ti !== undefined && ci !== undefined && ci >= ti);
  if (forward && (hasProseAfterThinking(thinkMsg) ||
      hasAssistantStopNotice(thinkMsg as { content?: unknown; stopReason?: unknown }))) return false;
  // Backward attach would put the thinking above prose that actually came
  // before it (Pi renders content in order). Forward/next-run attachment is
  // still correct: that block sits below the prose.
  if (!forward && hasProseBeforeThinking(thinkMsg)) return false;
  if (ti !== undefined && ci !== undefined) {
    const lo = Math.min(ti, ci), hi = Math.max(ti, ci);
    const prefix = boundaryPrefix(index);
    if (prefix[hi]! - prefix[lo + 1]! > 0) return false;
  }
  return true;
}

/** Nearest tool hosting a toolCall in entry order (forward, then back).
 *  Covers trees whose tool components are not mounted (tests, virtual rows):
 *  the transcript order still places the thinking. */
function entryNeighborRun(index: DetachIndex, message: unknown, forward: boolean): ToolRef | undefined {
  const at = index.entryIndex.get(message);
  if (at === undefined) return undefined;
  const step = forward ? 1 : -1;
  for (let k = at + step; k >= 0 && k < index.entryList.length; k += step) {
    const content = (index.entryList[k] as { message?: { content?: unknown } })?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const id = (block as { type?: unknown; id?: unknown })?.type === "toolCall"
        ? (block as { id?: unknown }).id
        : undefined;
      if (typeof id === "string") {
        const runId = traceEntries.get(id)?.runId;
        if (runId !== undefined) return { runId, toolCallId: id };
      }
    }
  }
  return undefined;
}

/** Transcript anchor for a stashed thinking: the neighboring tool in the
 *  same run (next preferred, else previous). Cross-run neighbors do not
 *  anchor — the render only honors same-run ids. */
function anchorFor(index: DetachIndex, at: number, prevTool: ToolRef | undefined, homeRunId: number): { before?: string; after?: string } {
  const next = index.nextTool[at];
  if (next && next.runId === homeRunId) return { before: next.toolCallId };
  if (prevTool && prevTool.runId === homeRunId) return { after: prevTool.toolCallId };
  return {};
}

/** Is the run's owner container above this thinking row in the mounted
 *  tree? A run can start at an earlier tool, so its one visible block sits
 *  above a later mixed row even though that row's own tool component mounts
 *  below it. That distinction decides whether detaching the row's thinking
 *  places it before or after the row's prose. */
function runOwnerAbove(index: DetachIndex, runId: number, thinkingAt: number): boolean {
  const owner = traceRuns.get(runId)?.[0];
  if (owner === undefined) return false;
  const at = index.toolPos.get(owner);
  return at !== undefined && at < thinkingAt;
}

/** One idempotent pass: detach every SAFE+hosted thinking row. Returns
 *  counts for /collapse diagnostics. Silent on every failure (cosmetic). */
export function detachPass(
  pi: ExtensionAPI,
  sessionManager?: unknown,
): { detached: number; skipped: number; reasons: SkipReasons } {
  const result = { detached: 0, skipped: 0, reasons: newSkipReasons() };
  const skip = (reason: keyof SkipReasons): void => { result.skipped++; result.reasons[reason]++; };
  lastDetachError = undefined;
  let walkedTotal = 0;
  let walkedThinking = 0;
  let walkedTools = 0;
  try {
    if (!isDetachEnabled() || !isHiddenThinking(pi)) {
      cleanupLiveHosts(pi);
      return result;
    }
    const tui = walkerTui();
    if (!tui || typeof tui !== "object") {
      cleanupLiveHosts(pi);
      return result;
    }
    if (!Array.isArray((tui as { children?: unknown }).children)) {
      cleanupLiveHosts(pi);
      return result;
    }
    const sm = sessionManager ?? lastSessionManager;
    const index = buildDetachIndex(tui, sm);
    const { ordered, byMessage, nextTool } = index;
    walkedTotal = ordered.length;
    for (const item of ordered) {
      if (item.kind === "thinking") walkedThinking++;
      else if (item.kind === "tool") walkedTools++;
    }
    // Last rendered entry (insertion order) for the walk-blind fallback.
    // Computed lazily: most passes never need it, and the registry can be
    // long.
    let newestEntry: { runId: number; toolCallId: string } | undefined;
    let newestEntryReady = false;
    const getNewestEntry = (): { runId: number; toolCallId: string } | undefined => {
      if (!newestEntryReady) {
        newestEntryReady = true;
        for (const [id, entry] of traceEntries) newestEntry = { runId: entry.runId, toolCallId: id };
      }
      return newestEntry;
    };
    let prev: { runId: number; toolCallId: string } | undefined;
    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i];
      if (item.kind !== "thinking") {
        if (item.kind === "tool") prev = { runId: item.runId, toolCallId: item.toolCallId };
        continue;
      }
      const { parent, row } = item;
      const message = (row as { lastMessage?: unknown }).lastMessage as {
        role?: unknown;
        content?: Array<{ type?: string; thinking?: string; id?: unknown }>;
        stopReason?: string;
      } | undefined;
      if (!message || message.role !== "assistant") {
        skip("role");
        continue;
      }
      // Live detach ends when the row settles (or turns mixed): restore its
      // own label before the completed pass inspects it. A still-streaming,
      // prose-free row keeps its provisional host.
      if (liveThinkingByRow.has(row)) {
        const settled = (row as { isStreaming?: unknown }).isStreaming !== true ||
          (message.stopReason != null && message.stopReason !== "pending");
        const visible = hasVisibleText((message as { content?: unknown } | undefined)?.content);
        // Keep a mixed row's hosted live thinking while its answer streams;
        // the liveDone flag stops the spinner and the completed pass adopts
        // the item at message_end.
        const keepMixed = !settled && visible && hasProseAfterThinking(message) &&
          !hasProseBeforeThinking(message);
        if (settled || (visible && !keepMixed)) {
          removeLiveThinking(row);
          clearPartialDetachedRow(row);
          restoreThinkingLabel(row, pi);
        }
      }
      let runId = hostRunFor(message);
      // A tool in the thinking's own message mounts after the whole row, so
      // prose that follows the thinking still lands between them. Treat that
      // as a forward attach (vetoed) instead of direct evidence.
      if (runId !== undefined && hasProseAfterThinking(message)) runId = undefined;
      if (runId === undefined) {
        // Live-edge guard: a thinking row whose message is not yet persisted
        // has no settled home — its tools may not have rendered (the poll
        // beats them). Falling back across a turn-resetting boundary would
        // teleport the thinking into the previous turn, so a guessed
        // neighbor only counts while its turn is still open (no user
        // message, session switch, or foreign tool since its tools
        // rendered); same-turn content splits never strand. Otherwise
        // defer — the poll retries once the tools land. A host toolCall in
        // the same message is direct evidence and always counts.
        // Persisted (history) messages keep the old behavior: their runs
        // are final.
        const settled = byMessage.has(message);
        const guessOk = (candidate: number | undefined): number | undefined =>
          candidate !== undefined && (settled || isTurnCurrent(candidate)) ? candidate : undefined;
        // Segment gate (spec: no run spans a visible message): a guessed
        // neighbor counts only with no user message, prose, or visible
        // custom between the thinking and that tool. Next preferred, else
        // previous — and a thinking past prose from every tool stands
        // alone instead of teleporting.
        const tryTool = (tool: { runId: number; toolCallId: string } | undefined): number | undefined => {
          if (!tool) return undefined;
          const g = guessOk(tool.runId);
          if (g === undefined) return undefined;
          return segmentClear(index, i, message, tool.toolCallId) ? g : undefined;
        };
        runId = tryTool(nextTool[i]) ?? tryTool(prev) ??
          tryTool(entryNeighborRun(index, message, true)) ?? tryTool(entryNeighborRun(index, message, false));
        if (runId === undefined && !settled) {
          // Walk-blind trees (no tool components mounted): the most
          // recently rendered tool is the turn's own while its turn is
          // open. Same guard — a stale newest means the tools are still
          // coming, so defer. Same segment gate.
          const newest = getNewestEntry();
          runId = tryTool(newest && isTurnCurrent(newest.runId) ? newest : undefined);
        }
      }
      const overrides = (row as { thinkingVisibilityOverrides?: unknown })
        .thinkingVisibilityOverrides as Map<number, boolean> | undefined;
      // A real Pi assistant row ALWAYS initializes this Map. If the field is
      // gone (Pi renamed it), do not guess: fail closed and leave the row
      // stock. Guessing `true` would detach a thinking the user explicitly
      // expanded and show nothing in its place.
      const piRow = (row as { constructor?: { name?: string } })?.constructor?.name === "AssistantMessageComponent";
      if (overrides === undefined && piRow) {
        skip("unsafe");
        continue;
      }
      if (runId === undefined) {
        // A same-message toolCall whose component has not mounted yet
        // already names the future run: host there (streaming, prose-free
        // only) instead of leaving the thinking outside until a tick.
        if ((row as { isStreaming?: unknown })?.isStreaming === true) {
          const futureText = extractThinkingText(message);
          const future = futureText && !hasProseAfterThinking(message) &&
            !hasVisibleText((message as { content?: unknown } | undefined)?.content)
            ? futureOwnTool(message) : undefined;
          if (future && futureText) {
            upsertLiveThinking(row, { runId: future.runId, before: future.toolCallId }, futureText, message);
            skip("streaming");
            continue;
          }
        }
        // No home: a completed thinking with nowhere to go collapses in
        // place (standalone block) instead of lingering as a stock row.
        // Streaming rows keep their live block; unsafe rows keep stock.
        if (liveThinkingByRow.has(row)) {
          removeLiveThinking(row);
          restoreThinkingLabel(row, pi);
        }
        const text = extractThinkingText(message);
        const concluded = text && message.stopReason != null;
        // A mixed row (prose + thinking) can stand alone too: this only
        // rewrites the thinking label, the prose stays exactly as it is.
        clearPartialDetachedRow(row);
        if (concluded &&
            (isSafeToDetach(message, true, overrides) || isPartialSafeToDetach(message, true, overrides))) {
          setStandaloneThinking(message, true);
        } else if (concluded) {
          // An unsafe conclusion (e.g. a tool-less abort) must go back to
          // the stock preview: the streaming pass may have marked the row
          // standalone before Pi knew how the message would end. Restore
          // is idempotent; the next poll would otherwise leave the block.
          setStandaloneThinking(message, false);
          restoreThinkingLabel(row, pi);
        }
        skip("nohome");
        continue;
      }
      const wholeSafe = isSafeToDetach(message, true, overrides);
      // Prose after this message's own thinking renders ABOVE the tool
      // components Pi mounts for that message. Detaching the thinking into
      // its own tool's run would therefore show it below its prose (and
      // inflate that block's count). Leave the row as the standalone label;
      // a run that mounts above it is still reachable through the guess
      // path, which walks in transcript order.
      // Only a message that owns a tool in THIS run can hoist itself: that
      // tool's component mounts after the whole row, so the block sits below
      // the prose. With no tool of its own in the run, the thinking came
      // after an earlier block and attaches backward into it, above the
      // prose, which is correct.
      // A row Pi is still streaming can gain prose after this thinking; the
      // structural flag is the honest "not settled yet" signal. Pi also
      // reports stopReason "pending" while streaming, so the message check in
      // isSafeToDetach treats that as not completed.
      if (runId !== undefined && (row as { isStreaming?: unknown })?.isStreaming === true) {
        const text = extractThinkingText(message);
        const visible = hasVisibleText((message as { content?: unknown } | undefined)?.content);
        const mixedProse = visible && hasProseAfterThinking(message) &&
          !hasProseBeforeThinking(message);
        if (text && (!visible || mixedProse)) {
          // A same-message toolCall whose component has not mounted yet
          // already names the future run: anchor before it (above the tool
          // that is about to appear) instead of guessing the previous run
          // and leaving the thinking outside until a tick.
          const future = futureOwnTool(message);
          const host = future ? { runId: future.runId, before: future.toolCallId }
            : { runId, ...anchorFor(index, i, prev, runId) };
          upsertLiveThinking(row, host, text, message, mixedProse);
        }
        skip("streaming");
        continue;
      }
      if (runId !== undefined && hasProseAfterThinking(message) && ownsToolInRun(message, runId) &&
          !runOwnerAbove(index, runId, i)) {
        // The row's own tool mounts below the row, so attaching the thinking
        // to that run would put the preview below prose that actually
        // follows the thinking. Keep the row's label as the block. But when
        // the run started at an EARLIER tool, its block is already above
        // this row: detaching puts the thinking back above its prose.
        // Forcing standalone there left the thinking row sitting below the
        // block it belongs to (the reported split).
        // It must stop being live-hosted first: reconcile skips hosted
        // rows, and the stock `Thinking...` label would otherwise stick.
        if (liveThinkingByRow.has(row)) forgetLiveRow(row);
        // A rebuild can re-add the row after its preview was stashed. The
        // row is the display now; keeping the stashed item would print the
        // thinking twice and inflate the header count.
        clearPartialDetachedRow(row);
        const stashedText = extractThinkingText(message);
        if (stashedText) dropStashedForMessage(message, stashedText);
        setStandaloneThinking(message, true);
        skip("ownprose");
        continue;
      }
      // Mixed message: prose stays, only the thinking children go.
      // Requires our label (proves the row is managed, never stock) so a
      // visible-thinking run can never match by label text.
      const text = extractThinkingText(message);
      if (!text) {
        skip("empty");
        continue;
      }
      let partialKids: unknown[] = [];
      if (!wholeSafe) {
        // Mixed message: prose stays, only the thinking children go.
        // The row's label must be OURS — derived from this message's own
        // thinking text — so a stock row can never match. Requiring a
        // middle ellipsis was wrong: a short thinking has none, and every
        // such row was vetoed as unsafe (the visible stray label).
        // Our managed-row map is the identity proof; label matching is the
        // fallback for synthetic rows. Narrow widths middle-truncate the
        // preview so a fixed 20-char stem check rejected our own label.
        const managed = isCollapseManagedLabel(row, message, text, pi);
        if (!isPartialSafeToDetach(message, true, overrides) || !managed) {
          skip("unsafe");
          continue;
        }
        if (runOwnerAbove(index, runId, i) && hasProseBeforeThinking(message)) {
          // The block is above this row, but the prose came before the
          // thinking. Detaching would print the thinking above prose that
          // actually preceded it; keep the row's own label below that prose.
          if (liveThinkingByRow.has(row)) forgetLiveRow(row);
          clearPartialDetachedRow(row);
          const stashedText = extractThinkingText(message);
          if (stashedText) dropStashedForMessage(message, stashedText);
          setStandaloneThinking(message, true);
          skip("prosebefore");
          continue;
        }
        partialKids = hiddenLabelKids(row);
        if (partialKids.length === 0) {
          // Already stashed for this run: the row's thinking kid is gone and
          // only the prose remains. A rebuild re-adds the kid, so re-detach
          // still runs when there is something to remove — but an empty row
          // must not be re-reported as a failure on every poll. Match by
          // message identity, not text: two messages may think the same
          // words and each owns a preview.
          const source = messageToken(message);
          const stashed = (runThinking.get(runId) ?? []).some((item) =>
            source !== undefined
              ? item.sourceKey === source || (item.key !== undefined && item.key.startsWith(`${source}:`))
              : item.text === text);
          if (stashed) {
            // Pi re-added the stock label child: the row now shows the
            // thinking itself. Keeping the preview would print it twice.
            if (hasHiddenThinkingKid(row)) dropStashedForMessage(message, text);
            else setPartialDetachedRow(row, message);
            continue;
          }
          skip("parent");
          continue;
        }
      }
      if (wholeSafe) {
        try {
          if (!parent || typeof parent.removeChild !== "function") {
            skip("parent");
            continue;
          }
          parent.removeChild(row);
          clearPartialDetachedRow(row);
        } catch {
          skip("remove");
          continue;
        }
      } else {
        const container = (row as { contentContainer?: { removeChild?: (c: unknown) => void } })?.contentContainer;
        if (!container || typeof container.removeChild !== "function") {
          skip("parent");
          continue;
        }
        let removed = 0;
        try {
          for (const kid of partialKids) {
            container.removeChild(kid);
            removed++;
          }
        } catch {
          // Non-atomic: a later kid threw. Stash when at least one went
          // (fail-visible: counted and still shown) rather than lose text.
          if (removed === 0) {
            skip("remove");
            continue;
          }
        }
        // A row left with nothing but spacers renders a stray blank line.
        // Live already drops the whole row; removal order (resume mounts
        // before the extension repairs) must not change the line count.
        // Whole detach already removed the row: never remove it twice.
        try {
          const cont = (row as { contentContainer?: { children?: Array<unknown>; removeChild?: (c: unknown) => void } })?.contentContainer;
          if (cont && Array.isArray(cont.children)) {
            const leftover = cont.children.filter((k) => !isSpacerLike(k));
            if (leftover.length === 0 && parent && typeof parent.removeChild === "function") {
              parent.removeChild(row);
              clearPartialDetachedRow(row);
            } else {
              setPartialDetachedRow(row, message);
            }
          } else {
            setPartialDetachedRow(row, message);
          }
        } catch {
          setPartialDetachedRow(row, message);
        }
      }
      // The completed item owns the row now. Keeping the provisional live
      // token would leave the row in liveThinkingRows forever (and a later
      // delta could duplicate the preview).
      if (liveThinkingByRow.has(row)) forgetLiveRow(row);
      setStandaloneThinking(message, false);
      const runs = extractThinkingRuns(message);
      if (runs.length === 0) {
        skip("empty");
        continue;
      }
      const anchor = anchorFor(index, i, prev, runId);
      const timing = thinkingTiming(message);
      const sourceKey = messageToken(message);
      const toolIds = toolIdsOfMessage(message);
      const texts = runThinking.get(runId) ?? [];
      for (let blockIndex = 0; blockIndex < runs.length; blockIndex++) {
        const blockText = runs[blockIndex]!;
        const key = itemKey(message, blockIndex);
        // Latest placement wins: Pi rebuilds re-add removed rows, so a
        // second detach of the same block moves it instead of duplicating it
        // across runs. Different messages with identical text are distinct
        // blocks and each keeps its own preview.
        if (key !== undefined) {
          for (const [other, otherTexts] of [...runThinking]) {
            if (other === runId) continue;
            const at = otherTexts.findIndex((item) => item.key === key);
            if (at >= 0) removeStashedAt(other, at);
          }
        }
        const same = texts.findIndex((item) =>
          key !== undefined ? item.key === key : item.text === blockText && item.key === undefined);
        if (same >= 0) {
          // Keep the user's in-place expansion: a Pi rebuild re-runs this
          // path for the same block, and silently closing the preview reads
          // as a lost click. `live` is dropped: the completed detach owns it.
          const wasOpen = texts[same]!.open === true;
          texts[same] = {
            text: blockText,
            ...(key !== undefined ? { key } : {}),
            ...(sourceKey !== undefined ? { sourceKey } : {}),
            ...(toolIds.length > 0 ? { toolIds } : {}),
            ...anchor,
            ...timing,
            ...(wasOpen ? { open: true } : {}),
          };
        } else {
          texts.push({
            text: blockText,
            ...(key !== undefined ? { key } : {}),
            ...(sourceKey !== undefined ? { sourceKey } : {}),
            ...(toolIds.length > 0 ? { toolIds } : {}),
            ...anchor,
            ...timing,
          });
        }
      }
      runThinking.set(runId, texts);
      hiddenRuns.add(runId);
      bumpRun(runId);
      tracePokeOwner(runId);
      result.detached++;
    }
  } catch (error) {
    // Cosmetic only; never break the event loop. Keep the failure in the
    // diagnostic: a silently swallowed pass used to report a healthy walk
    // while every later row was skipped.
    lastDetachError = error instanceof Error ? error.message : String(error);
  }
  lastDetachDiag =
    `walked ${walkedTotal} (${walkedThinking} thinking, ${walkedTools} tools); ` +
    `attached ${result.detached}; skipped ${result.skipped} ` +
    `(role=${result.reasons.role} nohome=${result.reasons.nohome} unsafe=${result.reasons.unsafe} ` +
    `empty=${result.reasons.empty} parent=${result.reasons.parent} remove=${result.reasons.remove} ` +
    `streaming=${result.reasons.streaming} ownprose=${result.reasons.ownprose} ` +
    `prosebefore=${result.reasons.prosebefore})`;
  return result;
}

/** One-line preview for the replacement row (Pi's own label styling). The
 *  budget is generous on purpose: the row itself middle-truncates to the
 *  terminal width, so the preview function must not pre-chop the text. */
export function thinkingRowPreview(theme: any, text: string): string {
  // No leading ellipsis: the row middle-truncates to its width, so the
  // line always starts with real text and carries exactly one middle cut.
  const preview = thinkingPreview(text, 240);
  try {
    return theme.italic(theme.fg("thinkingText", preview));
  } catch {
    return preview;
  }
}
