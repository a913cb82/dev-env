/** Per-row collapsed-thinking labels via a tree walk, not the global setter.
 *
 * Pi's `setHiddenThinkingLabel` applies one string to every assistant row,
 * so any preview repeats the newest turn on all older rows. The rows
 * themselves, however, are per-instance objects with their own
 * `setHiddenThinkingLabel` method — reachable by walking the public TUI
 * tree handed to the widget factory. This module relabels each row from its
 * own message: no prototype patching, no Pi changes. If the tree shape ever
 * stops matching, everything below bails to stock behavior (never throws).
 */
import { Container, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { ROW_RAIL, WHEEL_FRAMES, extractThinkingText, formatCharCount, formatRunDuration, hasThinkingText, hasVisibleText, isVisibleTextBlock, labelBudget, padLabel, stripAnsi, thinkingLabelForWidth, thinkingPreview, thinkingRunCount, truncateMiddle, wheelFrameAt } from "./logic.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { currentColumns, isHiddenThinking, liveOutputPad } from "./settings.js";
import { CollapsedLine, cachedThinkingMarkdown, dimText as dim, quietText as quiet, type MarkdownSlot } from "./line.js";
import { isHiddenThinkingRegion } from "./tree.js";

/** Widget key for the invisible handle holder (renders zero lines). */
export const WALKER_KEY = "collapse-thinking-walker";

/** Live TUI handle captured from the widget factory; unknown until the
 *  factory first runs (TUI mode only). */
let capturedTui: any = undefined;

/** Last reconcile outcome, reported by `/collapse`. */
let walkStatus = "inactive (no TUI handle)";

/** Rows already labeled for their current message: identity-keyed, so a
 *  steady transcript costs one Map lookup per row per pass and nothing else.
 *  WeakRefs would be purer; a WeakMap cannot be iterated for status, and
 *  entries die with their components anyway. */
/** Per-row label cache: message AND the width/pad it was built for. A
 *  resize must rebuild the label — a stale, wider label word-wraps its
 *  count — so width is part of the identity, not just the message. */
interface LabeledFor {
  message: unknown;
  width: number | undefined;
  pad: number;
  label?: unknown;
  standalone?: boolean;
}
let labeledFor = new WeakMap<object, LabeledFor>();

/** Rows whose current hidden label was written by this extension (or whose
 *  label ownership was proven by writing one). Detach uses this identity
 *  instead of matching a fixed prefix of the raw preview: middle truncation
 *  at narrow widths made the text heuristic reject our own label. */
let managedLabels = new WeakMap<object, { message?: unknown }>();

/** Rows that were partially detached: their thinking children were removed
 *  while their prose remains mounted. Pi rebuilds children on resize,
 *  invalidate and visibility changes; these rows must not be relabelled
 *  through Pi's setter (which would recreate the hidden label) and must
 *  strip any re-added hidden-thinking child before the next frame. */
let partialDetachedRows = new WeakMap<object, { message?: unknown }>();

/** Rows whose labels were written by writeStandaloneLabel. Ownership is
 *  explicit: a normal preview whose thinking text starts with
 *  `▸1 thinking` must not be mistaken for a standalone block, and narrow
 *  truncated labels must remain ours. */
let standaloneOwned = new WeakSet<object>();

export function noteCollapseManagedRow(row: unknown, message?: unknown): void {
  try {
    if (!row || typeof row !== "object") return;
    managedLabels.set(row, { message });
  } catch {
    // Cosmetic only.
  }
}

export function isPartialDetachedRow(row: unknown): boolean {
  return !!row && typeof row === "object" && partialDetachedRows.has(row);
}

export function setPartialDetachedRow(row: unknown, message?: unknown): void {
  try {
    if (!row || typeof row !== "object") return;
    partialDetachedRows.set(row, { message });
  } catch {
    // Cosmetic only.
  }
}

export function clearPartialDetachedRow(row: unknown): void {
  try {
    if (row && typeof row === "object") partialDetachedRows.delete(row);
  } catch {
    // Cosmetic only.
  }
}

/** Remove Pi's hidden-thinking children from a row we intentionally detached
 *  partially. Called before a frame after Pi rebuilt the row's children. */
export function healPartialDetachedRow(row: unknown): number {
  try {
    if (!isPartialDetachedRow(row)) return 0;
    const container = (row as { contentContainer?: { children?: unknown[]; removeChild?: (c: unknown) => void } })?.contentContainer;
    if (!container || !Array.isArray(container.children) || typeof container.removeChild !== "function") return 0;
    const kids = container.children.filter((child) => isHiddenThinkingRegion(child));
    let removed = 0;
    for (const kid of kids) {
      try {
        container.removeChild(kid);
        removed++;
      } catch {
        break;
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

/** Ownership proof for a row label. The managed map is the primary evidence;
 *  the label checks keep synthetic/test rows and pre-map rows working. */
export function isCollapseManagedLabel(
  row: unknown,
  message: unknown,
  text: string,
  pi?: ExtensionAPI,
): boolean {
  try {
    if (!row || typeof row !== "object") return false;
    const managed = managedLabels.get(row);
    if (managed && (message === undefined || managed.message === message)) return true;
    const raw = (row as { hiddenThinkingLabel?: unknown }).hiddenThinkingLabel;
    const label = typeof raw === "string" ? stripAnsi(raw) : "";
    if (!label) return false;
    if (STANDALONE_THINKING_LABEL.test(label)) return true;
    const stem = thinkingPreview(text, 240).slice(0, 20).trim();
    if (stem && label.includes(stem)) return true;
    const expected = stripAnsi(
      thinkingLabelForWidth(text, currentColumns(), liveOutputPad(pi ?? ({} as ExtensionAPI))),
    ).trim();
    return !!expected && label.trim() === expected;
  } catch {
    return false;
  }
}

/** Last full scan of thinking rows, reused by the per-delta streaming path.
 *  Walking the whole transcript on every token is O(all components); the
 *  settle/event walks refresh this cache, and streaming only scans when a
 *  live row is missing (a row mounted after the last scan). */
let rowCache: any[] = [];
/** Rows flagged streaming at the last scan (usually one). The per-delta
 *  path labels these directly: iterating every row per token made the
 *  cost O(transcript), not O(live). */
let liveRows: any[] = [];
/** Last row seen for a message object, for the handler-ordering case where
 *  the event message is one delta ahead of the row's own `lastMessage`. */
let rowByMessage = new WeakMap<object, any>();
/** Last extra scan attempt per streaming message, so a row that mounts a
 *  tick late gets found without scanning per token forever. */
let scannedFor = new WeakMap<object, number>();

/** Rows whose hidden-thinking line is currently hosted by a run (live
 *  detach). Their label is kept empty so Pi renders no separate row; the
 *  run's trace renders the live preview instead. */
let liveHostedRows = new WeakSet<object>();

/** Per-row UI state for a standalone thinking block. A row is one block:
 *  closed shows the header; open shows the header, one preview line (or
 *  the full text after a second click), and the footer. */
interface StandaloneView {
  open: boolean;
  expanded: boolean;
  /** Identity of the message this view belongs to; a reused Pi row starts
   *  collapsed for its new message. */
  message?: unknown;
  /** Reused expanded Markdown: a fresh instance per frame re-parsed the
   *  whole thinking block (4ms at 4KB, 17ms at 41KB). */
  markdown?: MarkdownSlot;
  /** Wall-clock first sighting of prose after this message's thinking.
   *  Once prose starts the thinking is done: the spinner stops and the
   *  displayed thinking span freezes while the answer streams. */
  proseStart?: number;
}
let standaloneViews = new WeakMap<object, StandaloneView>();

/** Current TUI theme, supplied by index from `ctx.ui.theme`. The thinking
 *  row itself is rendered by Pi, which already has the theme; our custom
 *  block must use the same colors instead of guessing ANSI codes. */
let themeProvider: (() => any) | undefined;
export function setThemeProvider(provider: (() => any) | undefined): void {
  themeProvider = provider;
}
/** Test-only direct theme; production uses the provider above. */
export function setActiveTheme(value: any): void {
  themeProvider = () => value;
}
function activeTheme(): any {
  try {
    return themeProvider?.();
  } catch {
    return undefined;
  }
}
const plainTheme = {
  fg: (_color: string, text: string) => text,
  italic: (text: string) => text,
  style: (text: string) => text,
};

/** Mark one row as live-hosted. Detach owns the state; labels only honor it
 *  so no label pass can resurrect the line. */
export function setRowLiveHosted(row: unknown, on: boolean): void {
  try {
    if (!row || typeof row !== "object") return;
    if (on) {
      liveHostedRows.add(row);
      standaloneViews.delete(row);
    } else {
      liveHostedRows.delete(row);
    }
  } catch {
    // Cosmetic only.
  }
}

export function isRowLiveHosted(row: unknown): boolean {
  try {
    return !!row && typeof row === "object" && liveHostedRows.has(row);
  } catch {
    return false;
  }
}

/** The row's current message, if it has one. */
function rowMessage(row: unknown): unknown {
  return (row as { lastMessage?: unknown } | undefined)?.lastMessage;
}

/** A row mounted for a message that has not finished streaming. Pi may hand
 *  the row a different message object than the event carries, so identity
 *  alone can miss the first delta; pending is the safe fallback. */
function isPendingAssistant(message: unknown): boolean {
  const msg = message as { role?: unknown; stopReason?: unknown } | undefined;
  return msg?.role === "assistant" && (msg.stopReason == null || msg.stopReason === "pending");
}

/** A mounted thinking row that is still being appended to. Pi's flag is the
 *  authoritative live signal for the per-render and poll paths. */
function rowIsStreaming(row: unknown): boolean {
  return !!row && typeof row === "object" &&
    (row as { isStreaming?: unknown }).isStreaming === true;
}

/** The row for an update. Handlers may run before or after Pi applies the
 *  delta: match by message identity first, then the one live row, then the
 *  just-mounted last row (its `lastMessage` is still undefined). Returns
 *  undefined when the answer is ambiguous — a missed frame is better than
 *  moving another row's thinking. */
export function findStreamingRow(message?: unknown): unknown | undefined {
  try {
    if (message) {
      const byMessage = rowByMessage.get(message as object);
      if (byMessage && isThinkingRow(byMessage)) return byMessage;
    }
    if (rowCache.length === 0) refreshThinkingRows();
    const live = (): unknown[] => liveRows.filter((row) => isThinkingRow(row) &&
      (row as { isStreaming?: unknown }).isStreaming === true);
    const one = live();
    if (one.length === 1) return one[0];
    if (message) {
      const last = rowCache[rowCache.length - 1];
      const lastLive = (last as { isStreaming?: unknown } | undefined)?.isStreaming === true;
      if (last && isThinkingRow(last) &&
          (rowMessage(last) === undefined || rowMessage(last) === message ||
           (lastLive && isPendingAssistant(rowMessage(last))))) {
        return last;
      }
    }
    // No second full tree walk: the row list is refreshed by the settle/poll
    // passes. A miss costs one frame; two walks per token was the expensive
    // case (the row mounts on a later delta anyway).
    return undefined;
  } catch {
    return undefined;
  }
}

/** Re-scan and cache the mounted thinking rows. Returns the row count. */
export function refreshThinkingRows(): number {
  try {
    const rows: unknown[] = [];
    if (capturedTui && Array.isArray((capturedTui as { children?: unknown }).children)) {
      collectRows(capturedTui, rows);
    }
    rowCache = rows;
    liveRows = [];
    rowByMessage = new WeakMap<object, unknown>();
    for (const row of rows) {
      const own = (row as { lastMessage?: unknown }).lastMessage;
      if (own && typeof own === "object") rowByMessage.set(own, row);
      if ((row as { isStreaming?: unknown }).isStreaming === true) liveRows.push(row);
    }
    return rows.length;
  } catch {
    rowCache = [];
    return 0;
  }
}

/** Test-only reset: clear walker handle, caches and counters so a
 *  render test starts from a known world. Production never calls it. */
export function resetLabelsState(): void {
  capturedTui = undefined;
  managedLabels = new WeakMap<object, { message?: unknown }>();
  partialDetachedRows = new WeakMap<object, { message?: unknown }>();
  standaloneOwned = new WeakSet<object>();
  regionInstalls = new WeakMap<object, { pi: ExtensionAPI; original?: (event: any) => unknown }>();
  rowColumns = new WeakMap<object, { cols: number; pad: number; message: unknown; label: unknown }>();
  walkStatus = "inactive (no TUI handle)";
  labeledFor = new WeakMap<object, LabeledFor>();
  streamLabelAt = new WeakMap<object, number>();
  streamWrites = 0;
  standaloneMessages = new WeakSet<object>();
  standaloneSeen = new WeakMap<object, { first: number; done?: number; streaming: boolean }>();
  rowCache = [];
  liveRows = [];
  rowByMessage = new WeakMap<object, unknown>();
  scannedFor = new WeakMap<object, number>();
  liveHostedRows = new WeakSet<object>();
  standaloneViews = new WeakMap<object, StandaloneView>();
  themeProvider = undefined;
}

/** Thinking with nowhere to go: a streaming block before a host exists, or
 *  a completed message detach could not host (no tools in any reachable
 *  run), collapses in place instead of lingering as stock text. Set by the
 *  streaming/poll passes and detachPass; honored by the reconcile below. */
let standaloneMessages = new WeakSet<object>();
/** First sighting + completion per standalone message, for the duration. */
let standaloneSeen = new WeakMap<object, { first: number; done?: number; streaming: boolean }>();
export function setStandaloneThinking(message: unknown, on: boolean): void {
  try {
    if (!message || typeof message !== "object") return;
    if (on) standaloneMessages.add(message);
    else standaloneMessages.delete(message);
  } catch {
    // Cosmetic only.
  }
}
/** Collapsed form for homeless thinking: `▸N thinking  DURATION`, sized
 *  to the label width. The `▸` marker makes it read as one more collapsed
 *  block (a run header) rather than a stray row. A pure thinking row gets
 *  the custom block view; a mixed row still uses Pi's native toggle. The
 *  duration is the block's total span (message start to completion, or to
 *  now while it streams), so even a sub-second block shows `0s` rather than
 *  disappearing. Pure. */
export function standaloneThinkingLabel(
  count: number,
  durationMs: number | undefined,
  width: number,
  live = false,
): string {
  // A standalone thinking is a block of its own: same marker grammar as a
  // run header. While it streams it carries the wheel, exactly like a live
  // run header; settled it keeps the static `▸`.
  const marker = live ? WHEEL_FRAMES[wheelFrameAt()]! : "▸";
  const left = `${marker}${count} thinking`;
  const budget = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 77;
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return visibleWidth(left) <= budget ? left : truncateMiddle(left, budget);
  }
  const right = formatRunDuration(durationMs);
  if (visibleWidth(left) + 1 + visibleWidth(right) <= budget) return padLabel(left, right, budget);
  // Preserve the marker + `N thinking` identifier; only the duration shrinks
  // (or disappears) when the pane is too narrow.
  const room = budget - visibleWidth(left) - 1;
  if (room >= 1) return `${left} ${truncateMiddle(right, room)}`;
  return visibleWidth(left) >= 4 && budget >= 4 ? truncateMiddle(left, budget) : left;
}

/** Standalone thinking labels are already blocks: the row-rail pass must not
 *  add a second wheel/marker in the pad cell. */
const WHEEL_GLYPH_CLASS = WHEEL_FRAMES.map((glyph) => glyph.replace(/[\\\]\[]/g, "\\$&")).join("");
export const STANDALONE_THINKING_LABEL = new RegExp(`^\\s*(?:▸|[${WHEEL_GLYPH_CLASS}])\\d+ thinking\\b`);

export function walkerStatus(): string {
  return walkStatus;
}

/** The live TUI handle captured by the walker widget (undefined until the
 *  factory first runs; TUI mode only). The detach pass reuses it. */
export function walkerTui(): unknown {
  return capturedTui;
}

/** Stash the live TUI handle. Called from the widget factory only — never
 *  labels anything (factories run during render; labeling there would loop). */
export function captureWalkerTui(tui: unknown): void {
  try {
    if (tui && typeof tui === "object" && tui !== capturedTui) {
      capturedTui = tui;
      // A new tree can reuse the same live flags on rows that are gone.
      // Drop the row cache so the next streaming delta rescans new rows;
      // the TUI handle itself is stable across a session, so this does not
      // run per render.
      rowCache = [];
      liveRows = [];
      rowByMessage = new WeakMap<object, unknown>();
      scannedFor = new WeakMap<object, number>();
    }
  } catch {
    // A hostile handle is the same as no handle: stock behavior.
  }
}

/** An assistant thinking row, duck-typed (never `instanceof`: jiti breaks it).
 *  Real rows expose all three; anything else is skipped. */
export function isThinkingRow(node: unknown): node is {
  lastMessage: { role?: unknown; content?: unknown };
  hiddenThinkingLabel: unknown;
  setHiddenThinkingLabel(label: string): void;
  updateContent(message: unknown, streaming?: boolean): void;
} {
  if (!node || typeof node !== "object") return false;
  const candidate = node as Record<string, unknown>;
  if (
    typeof candidate.setHiddenThinkingLabel !== "function" ||
    typeof candidate.updateContent !== "function" ||
    typeof (candidate.lastMessage as Record<string, unknown> | undefined)?.role !== "string"
  ) {
    return false;
  }
  // A prose-only assistant row renders no thinking region: it is not a
  // thinking row (walking it inflates detach skips and heals nothing).
  const content = (candidate.lastMessage as { content?: unknown })?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => (block as { type?: unknown } | null | undefined)?.type === "thinking");
}

/** A mounted assistant row with user-visible prose (agent-to-user text).
 *  Mixed rows (prose + thinking) count: their prose is a segment boundary
 *  for OTHER thinkings, while their own thinking still hosts same-message. */
export function hasVisibleProse(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const lastMessage = (node as { lastMessage?: unknown }).lastMessage;
  if (!lastMessage || typeof lastMessage !== "object") return false;
  if ((lastMessage as { role?: unknown }).role !== "assistant") return false;
  return hasVisibleText((lastMessage as { content?: unknown }).content);
}


/** Pi writes OSC marks (133;A/B/C) and styles (SGR) before the pad cell. */
const OSC_AT = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;
const SGR_AT = /\x1b\[[0-9;]*m/y;

/** Index just past the escape sequences that start at `from`. */
function escapeEnd(text: string, from = 0): number {
  let i = from;
  for (;;) {
    OSC_AT.lastIndex = i;
    if (OSC_AT.test(text)) {
      i = OSC_AT.lastIndex;
      continue;
    }
    SGR_AT.lastIndex = i;
    if (SGR_AT.test(text)) {
      i = SGR_AT.lastIndex;
      continue;
    }
    return i;
  }
}

/** Index of the rendered line that IS this row's hidden-thinking label,
 *  plus the escape-aware offsets railLines needs to rewrite it. Matches by
 *  label identity (plus the extension's own styling), never by visible
 *  text, so prose repeating the preview can never match. */
function findLabelLines(
  lines: string[],
  label: unknown,
  pad: number,
): Array<{ index: number; at: number; textAt: number }> {
  const found: Array<{ index: number; at: number; textAt: number }> = [];
  if (typeof label !== "string" || label === "") return found;
  const spaces = " ".repeat(Math.max(0, pad));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (typeof line !== "string") continue;
    const at = escapeEnd(line);
    if (line.slice(at, at + pad) !== spaces) continue;
    const textAt = escapeEnd(line, at + pad);
    if (!line.startsWith(label, textAt)) continue;
    // The label owns the line: after it, only escapes and padding may
    // follow (Pi closes its styling before the row's trailing spaces).
    let whole = true;
    for (let j = textAt + label.length; ; ) {
      j = escapeEnd(line, j);
      if (j >= line.length) break;
      if (line[j] !== " ") {
        whole = false;
        break;
      }
      j++;
    }
    if (whole) found.push({ index: i, at, textAt });
  }
  return found;
}

/** Put the run rail in the pad cell of the hidden-thinking line only. Rows
 *  are Pi's `Text` at `outputPad`, so the rail must replace that cell rather
 *  than be prefixed to the label: same width, content still on column 2, and
 *  the label Pi renders is otherwise untouched.
 *
 *  The row is identified by its label appearing verbatim, not by its visible
 *  text: the label carries the extension's own italic-off escape, so prose
 *  that repeats the preview reads the same but is a different line. Anything
 *  unexpected (no such line, visible thinking, no pad) returns the stock
 *  lines, and the miss path hands back the very same array — renders are
 *  hot.
 *
 *  While the row is still being appended to (its own isStreaming flag) the
 *  pad cell shows the wall-clock wheel instead of the rail — the same
 *  glyphs tool rows spin, read at render time so Pi's own repaint cycle
 *  (streaming deltas plus the Working ticks) turns it with no timer and no
 *  poke handle. Settled rows keep the rail. The wheel inherits the label's
 *  own grey style: motion, not color, carries the live signal here. */
function railLines(lines: string[], row: any, pi: ExtensionAPI): string[] {
  try {
    if (!isHiddenThinking(pi)) return lines;
    const label = row?.hiddenThinkingLabel;
    if (typeof label !== "string" || label === "") return lines;
    const pad = typeof row?.outputPad === "number" ? row.outputPad : liveOutputPad(pi);
    if (pad < 1) return lines;
    const found = findLabelLines(lines, label, pad);
    if (found.length === 0) return lines;
      // Replace the FIRST pad cell with the rail in the label's own style;
      // the remaining pad, the label and its style stay where Pi put them.
      // A streaming row is still live: spin the wheel in that same cell.
      const streaming = (row as { isStreaming?: unknown })?.isStreaming === true;
      // A standalone thinking already carries its own `▸` marker in the
      // label; adding a rail would double the marker.
      if (rowHasStandaloneLabel(row)) return lines;
      const glyph = streaming ? WHEEL_FRAMES[wheelFrameAt()]! : ROW_RAIL;
      const out = lines.slice();
      // One row can carry several hidden-thinking lines (thinking -> tool ->
      // thinking in one message). Pi renders the same label on each; rail
      // every one, not just the first.
      for (const { index, at, textAt } of found) {
        const line = out[index];
        if (typeof line !== "string") continue;
        out[index] =
          line.slice(0, at) +
          line.slice(at + pad, textAt) +
          glyph +
          "\x1b[0m" +
          line.slice(at + 1);
      }
      return out;
  } catch {
    return lines;
  }
}


interface StandaloneInfo {
  runs: number;
  /** Still actively thinking: show the wheel. False once prose follows the
   *  thinking or the message completed. */
  live: boolean;
  duration?: number;
}

/** True when a visible prose block comes after a non-blank thinking run.
 *  That prose starts the answer, so the thinking block is done even though
 *  Pi's assistant message is still streaming. */
function hasProseAfterThinking(message: unknown): boolean {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  let sawThinking = false;
  for (const block of content) {
    const part = block as { type?: unknown; thinking?: unknown } | null | undefined;
    if (part?.type === "thinking") {
      if (typeof part.thinking === "string" && part.thinking.trim() !== "") sawThinking = true;
    } else if (isVisibleTextBlock(block) && sawThinking) {
      return true;
    }
  }
  return false;
}

/** A message is settled when Pi assigned any stop reason other than the
 *  empty/pending marker. `length` is a final stop: the answer was truncated,
 *  not still streaming. */
function messageComplete(message: unknown): boolean {
  const stop = (message as { stopReason?: unknown } | undefined)?.stopReason;
  return typeof stop === "string" && stop !== "" && stop !== "pending";
}

/** True when prose comes before a non-blank thinking run: the thinking must
 *  stay below that prose, so a standalone block above the row would lie. */
function hasProseBeforeThinking(message: unknown): boolean {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  let sawProse = false;
  for (const block of content) {
    const part = block as { type?: unknown; thinking?: unknown } | null | undefined;
    if (isVisibleTextBlock(block)) sawProse = true;
    else if (part?.type === "thinking" &&
      typeof part.thinking === "string" && part.thinking.trim() !== "" && sawProse) return true;
  }
  return false;
}

/** The block's own clock: message timestamp to durationMs (settled) or to
 *  `now` (streaming). First sighting is the fallback when Pi omits the
 *  timestamp. `standaloneSeen` makes the raw block stable across renders. */
function standaloneInfo(message: unknown, now = Date.now(), row?: object): StandaloneInfo {
  const msg = message as {
    content?: unknown; stopReason?: unknown; timestamp?: unknown; durationMs?: unknown;
  };
  const runs = thinkingRunCount(message);
  const start = typeof msg?.timestamp === "number" && Number.isFinite(msg.timestamp)
    ? msg.timestamp
    : undefined;
  const view = row && typeof row === "object" ? standaloneView(row, message) : undefined;
  const proseAfter = hasProseAfterThinking(message);
  if (proseAfter && view && view.proseStart === undefined) view.proseStart = now;
  let seen = standaloneSeen.get(message as object);
  const complete = messageComplete(message);
  const live = !complete && !proseAfter;
  if (!seen) {
    seen = { first: start ?? now, streaming: !complete };
    standaloneSeen.set(message as object, seen);
  }
  if (start !== undefined) seen.first = start;
  if (!complete) seen.streaming = true;
  // Only a block observed while streaming has a completion time we saw.
  // A message that was already complete at first sight (resume/reload) has
  // no duration; stamping `now` rendered its AGE as the thinking time
  // ("45m0s" for a 45-minute-old message).
  if (complete && seen.done === undefined && seen.streaming) seen.done = now;
  const stated = typeof msg?.durationMs === "number" && Number.isFinite(msg.durationMs)
    ? Math.max(0, msg.durationMs)
    : undefined;
  let duration: number | undefined;
  if (stated !== undefined) duration = stated;
  else if (proseAfter) {
    // While the answer streams, freeze the displayed span at the moment
    // prose began; a settled restored message without durationMs stays
    // timeless (matching resume).
    const base = seen.first;
    const frozen = view?.proseStart;
    duration = complete ? undefined
      : frozen !== undefined ? Math.max(0, frozen - base) : Math.max(0, now - base);
  } else if (seen.done !== undefined) {
    duration = Math.max(0, seen.done - seen.first);
  } else {
    duration = complete ? undefined : Math.max(0, now - seen.first);
  }
  return { runs, live, duration };
}

/** Write the collapsed form for a standalone thinking, streaming or
 *  homeless (see setStandaloneThinking). Never cached: the duration ticks
 *  until it freezes at completion. */
function writeStandaloneLabel(
  row: any,
  message: unknown,
  width: number | undefined,
  pad: number,
  nowMs = Date.now(),
  pi?: ExtensionAPI,
): void {
  try {
    const info = standaloneInfo(message, nowMs, row);
    const label = standaloneThinkingLabel(Math.max(1, info.runs), info.duration, labelBudget(width, pad), info.live);
    if (row.hiddenThinkingLabel !== label) writeLabel(row, label);
    noteCollapseManagedRow(row, message);
    try {
      if (row && typeof row === "object") standaloneOwned.add(row);
    } catch {
      // Cosmetic only.
    }
    // writeLabel can fall back to setHiddenThinkingLabel, which rebuilds the
    // content tree and its label MouseRegion. Re-patch after the write.
    if (pi) installStandaloneRegion(row, pi);
  } catch {
    // Cosmetic only.
  }
}

/** The hidden label is Pi's MouseRegion around a Text child. Historical rows
 *  can reach that child even when the row-level handleMouse shadow is absent
 *  (or replaced by a Pi rebuild); route the label click to the block instead
 *  of Pi's native full-text expansion. */
const STANDALONE_REGION = Symbol("collapseStandaloneRegion");
let regionInstalls = new WeakMap<object, { pi: ExtensionAPI; original?: (event: any) => unknown }>();
function standaloneLabelRegions(row: any): any[] {
  const children = row?.contentContainer?.children;
  if (!Array.isArray(children)) return [];
  const expected = stripAnsi(String(row?.hiddenThinkingLabel ?? "")).trim();
  const regions: any[] = [];
  for (const child of children) {
    if (!isHiddenThinkingRegion(child)) continue;
    const text = (child as any)?.child;
    if (typeof text?.text !== "string") continue;
    const rendered = stripAnsi(text.text);
    if (expected && rendered.includes(expected)) {
      regions.push(child);
    } else if (!managedLabels.has(row) && STANDALONE_THINKING_LABEL.test(rendered)) {
      regions.push(child);
    }
  }
  return regions;
}

function installStandaloneRegion(row: any, pi: ExtensionAPI): boolean {
  try {
    let installed = false;
    for (const region of standaloneLabelRegions(row)) {
      const prior = regionInstalls.get(region);
      if (prior && prior.pi === pi) continue;
      const original = prior ? prior.original :
        (typeof region.onMouse === "function" ? region.onMouse : undefined);
      region.onMouse = (event: any): unknown => {
        try {
          if (event?.type === "click" && event?.button === "left" &&
              rowHasStandaloneLabel(row) &&
              (standaloneEligible(row, pi) || standaloneMixedEligible(row, pi) ||
                standaloneInlineApplicable(row, pi))) {
            const view = standaloneView(row, (row as any)?.lastMessage);
            view.open = true;
            view.expanded = false;
            installRowRail(row, pi);
            requestRowRender();
            return { handled: true };
          }
        } catch {
          // Fail open to Pi's stock click handler.
        }
        try {
          return original ? original(event) : undefined;
        } catch {
          return undefined;
        }
      };
      region[STANDALONE_REGION] = pi;
      regionInstalls.set(region, { pi, original });
      installed = true;
    }
    return installed;
  } catch {
    return false;
  }
}

/** Write a row's label WITHOUT rebuilding its content. Pi builds the hidden
 *  label as one `Text` inside a `MouseRegion`; the styled string is
 *  `theme.italic(theme.fg("thinkingText", label))`, so replacing the old
 *  label inside that string keeps Pi's styling exactly. `updateContent`
 *  would instead re-create every Markdown block of the message, which is
 *  what makes a resize feel slow. Any unexpected shape falls back to Pi's
 *  setter (correct, just slower). */
function writeLabel(row: any, label: string): boolean {
  try {
    const old = row?.hiddenThinkingLabel;
    const children = row?.contentContainer?.children;
    if (typeof old === "string" && old !== "" && old !== label && Array.isArray(children)) {
      let hit = 0;
      for (const child of children) {
        if (!isHiddenThinkingRegion(child)) continue;
        const text = (child as any)?.child;
        if (!text || typeof text.setText !== "function" || typeof text.text !== "string") continue;
        const at = text.text.indexOf(old);
        if (at < 0) continue;
        text.setText(text.text.slice(0, at) + label + text.text.slice(at + old.length));
        hit++;
      }
      if (hit > 0) {
        row.hiddenThinkingLabel = label;
        return true;
      }
    }
  } catch {
    // Fall through: Pi's setter always works.
  }
  if (partialDetachedRows.has(row)) {
    // Already partially detached: update the field without asking Pi to
    // rebuild children (which would recreate the hidden thinking row).
    row.hiddenThinkingLabel = label;
    return true;
  }
  try {
    row.setHiddenThinkingLabel(label);
  } catch {
    return false;
  }
  return false;
}

/** Put a normal preview label back on a row that is no longer live-hosted
 *  (fail-open, prose arrival, or completion before detach). */
export function restoreThinkingLabel(row: unknown, pi: ExtensionAPI): void {
  try {
    if (!row || typeof row !== "object" || !isThinkingRow(row)) return;
    const message = row.lastMessage as { role?: unknown; content?: unknown } | undefined;
    if (!message || message.role !== "assistant") return;
    const thinking = extractThinkingText(message);
    if (!thinking) return;
    const width = currentColumns();
    const pad = liveOutputPad(pi);
    installRowRail(row, pi);
    const before = row.hiddenThinkingLabel;
    try { standaloneOwned.delete(row); } catch { /* cosmetic */ }
    if (rowIsStreaming(row) || standaloneMessages.has(message) || hasProseAfterThinking(message)) {
      writeStandaloneLabel(row, message, width, pad, undefined, pi);
      if (row.hiddenThinkingLabel !== before) requestRowRender();
      return;
    }
    const label = thinkingLabelForWidth(thinking, width, pad);
    if (row.hiddenThinkingLabel !== label) {
      writeLabel(row, label);
      requestRowRender();
    }
    noteCollapseManagedRow(row, message);
    labeledFor.set(row, { message, width, pad, label: row.hiddenThinkingLabel, standalone: false });
  } catch {
    // Fail-open: the poll's reconcile labels it.
  }
}

/** Last width/message/label each row was rendered with. A render is the only
 *  place that learns about a resize (Pi has no resize event), so the row's
 *  own render repairs the label before the frame is drawn. The message and
 *  actual label are part of the cache key: a visibility toggle or Pi rebuild
 *  at the same width must not be mistaken for a steady row. */
let rowColumns = new WeakMap<object, { cols: number; pad: number; message: unknown; label: unknown }>();

/** Relabel one row in place when the terminal width, message or label state
 *  changed since its last render. Runs before the row renders, so the resize
 *  frame is already correct instead of waiting for the 1s poll. */
function maybeRelabel(row: any, pi: ExtensionAPI): void {
  try {
    const cols = currentColumns();
    if (cols === undefined) return;
    if (!isHiddenThinking(pi)) return;
    if (isRowLiveHosted(row)) return;
    const message = row.lastMessage;
    if (message?.role !== "assistant") return;
    const thinking = extractThinkingText(message);
    if (!thinking) return;
    const pad = liveOutputPad(pi);
    const cached = rowColumns.get(row);
    if (cached && cached.cols === cols && cached.pad === pad && cached.message === message &&
        cached.label === row.hiddenThinkingLabel) return;
    // A standalone or still-streaming thinking wears the `N thinking` block
    // label; the preview belongs inside an opened run and must not replace
    // the block on a resize render.
    if (standaloneMessages.has(message as object) || rowIsStreaming(row) ||
        (rowHasStandaloneLabel(row) && (standaloneEligible(row, pi) || standaloneMixedEligible(row, pi)))) {
      setStandaloneThinking(message, true);
      writeStandaloneLabel(row, message, cols, pad, undefined, pi);
      rowColumns.set(row, { cols, pad, message, label: row.hiddenThinkingLabel });
      return;
    }
    const label = thinkingLabelForWidth(thinking, cols, pad);
    if (isPartialDetachedRow(row)) row.hiddenThinkingLabel = label;
    else if (row.hiddenThinkingLabel !== label) writeLabel(row, label);
    try { standaloneOwned.delete(row); } catch { /* cosmetic */ }
    noteCollapseManagedRow(row, message);
    labeledFor.set(row, { message, width: cols, pad, label: row.hiddenThinkingLabel, standalone: false });
    rowColumns.set(row, { cols, pad, message, label: row.hiddenThinkingLabel });
  } catch {
    // Fail-open: the poll relabels on its next pass.
  }
}

/** Pi streams fresh message copies with the same timestamp on every delta
 *  and on message_end. Treat those as the same logical message so an open
 *  block does not collapse on the next frame; only a reused row carrying a
 *  genuinely different message starts closed. */
function sameStandaloneMessage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as { role?: unknown; timestamp?: unknown };
  const right = b as { role?: unknown; timestamp?: unknown };
  if (left.role !== right.role) return false;
  return left.timestamp !== undefined && right.timestamp !== undefined &&
    left.timestamp === right.timestamp;
}

function standaloneView(row: object, message?: unknown): StandaloneView {
  let view = standaloneViews.get(row);
  if (!view) {
    view = { open: false, expanded: false, message };
    standaloneViews.set(row, view);
  } else if (message !== undefined && view.message === undefined) {
    view.message = message;
  } else if (message !== undefined && !sameStandaloneMessage(view.message, message)) {
    view.open = false;
    view.expanded = false;
    view.markdown = undefined;
    view.proseStart = undefined;
    view.message = message;
  }
  return view;
}

/** A standalone label is ownership proof. Pi hands the row a fresh message
 *  object at message_end; the label written for the streaming copy would
 *  otherwise stop matching `standaloneMessages` and the row would fall back
 *  to Pi's native label click (full Markdown, no block chrome). */
function rowHasStandaloneLabel(row: any): boolean {
  const label = row?.hiddenThinkingLabel;
  if (typeof label !== "string" || label === "") return false;
  if (row && typeof row === "object" && standaloneOwned.has(row)) return true;
  // Synthetic rows / pre-ownership callers: a regex match proves ownership
  // only when no managed preview label was written for this row.
  if (row && typeof row === "object" && managedLabels.has(row)) return false;
  return STANDALONE_THINKING_LABEL.test(label);
}

/** Structural eligibility for the custom block, before ownership. */
function standaloneEligible(row: any, pi?: ExtensionAPI): boolean {
  if (!row || typeof row !== "object") return false;
  if (pi && !isHiddenThinking(pi)) return false;
  if (isRowLiveHosted(row)) return false;
  const container = row.contentContainer as { children?: unknown } | undefined;
  if (!container || !Array.isArray(container.children)) return false;
  const message = row.lastMessage as {
    role?: unknown; stopReason?: unknown; content?: unknown;
  } | undefined;
  if (!message || message.role !== "assistant") return false;
  if (hasVisibleProse(row)) return false;
  const stop = message.stopReason;
  if (stop === "aborted" || stop === "error" || stop === "length") return false;
  return hasThinkingText(message);
}

/** A pure thinking row that owns a standalone block. Mixed rows keep their
 *  prose and native label click: this custom block must never hide prose.
 *  Error/abort/length rows carry extra Pi-rendered lines and stay stock. */
function standaloneCandidate(row: any, pi?: ExtensionAPI): boolean {
  try {
    if (!standaloneEligible(row, pi)) return false;
    const message = row.lastMessage as object;
    return standaloneMessages.has(message) ||
      (row as { isStreaming?: unknown }).isStreaming === true ||
      rowHasStandaloneLabel(row);
  } catch {
    return false;
  }
}

/** Structural eligibility for a mixed row (thinking followed by prose) to
 *  keep the same standalone block shape above its prose. Rows whose worry is
 *  prose BEFORE the thinking, abort/error/length stop lines, or a live host
 *  stay on Pi's native inline layout. */
function standaloneMixedEligible(row: any, pi?: ExtensionAPI): boolean {
  if (!row || typeof row !== "object") return false;
  if (pi && !isHiddenThinking(pi)) return false;
  if (isRowLiveHosted(row)) return false;
  const container = row.contentContainer as { children?: unknown } | undefined;
  if (!container || !Array.isArray(container.children)) return false;
  const message = row.lastMessage as {
    role?: unknown; stopReason?: unknown; content?: unknown;
  } | undefined;
  if (!message || message.role !== "assistant") return false;
  const stop = message.stopReason;
  if (stop === "aborted" || stop === "error" || stop === "length") return false;
  if (!hasThinkingText(message)) return false;
  if (hasProseBeforeThinking(message)) return false;
  return hasProseAfterThinking(message);
}

function standaloneMixedCandidate(row: any, pi?: ExtensionAPI): boolean {
  try {
    if (!standaloneMixedEligible(row, pi)) return false;
    const message = row.lastMessage as object;
    return standaloneMessages.has(message) ||
      (row as { isStreaming?: unknown }).isStreaming === true ||
      rowHasStandaloneLabel(row);
  } catch {
    return false;
  }
}

function rowOutputPad(row: any, pi?: ExtensionAPI): number {
  const own = row?.outputPad;
  if (typeof own === "number" && Number.isFinite(own) && own >= 0) return Math.floor(own);
  return liveOutputPad(pi ?? ({} as ExtensionAPI));
}

/** Block lines for a standalone thinking row. Mirrors paintTrace's shape:
 *  the header keeps the top, one preview or the expanded text follows, and
 *  the footer closes it. Returns undefined when the row is not eligible or
 *  rendering fails, so the row's native render is always a safe fallback. */
function standaloneLines(row: any, width: number, pi?: ExtensionAPI): string[] | undefined {
  try {
    return buildStandaloneLines(row, width, pi);
  } catch {
    return undefined;
  }
}

/** Header + optional preview/full text + footer for one thinking block.
 *  `withSpacer` includes the blank row Pi keeps above a thinking block. */
function standaloneBlockLines(
  row: any,
  message: unknown,
  width: number,
  pi: ExtensionAPI | undefined,
  withSpacer: boolean,
): string[] | undefined {
  const view = standaloneView(row, message);
  const info = standaloneInfo(message, Date.now(), row);
  const theme = activeTheme() ?? plainTheme;
  const pad = rowOutputPad(row, pi);
  const live = info.live;
  const time = info.duration === undefined ? "" : formatRunDuration(info.duration);
  const right = time ? dim(theme, time) : "";
  const left = quiet(theme, `${Math.max(1, info.runs)} thinking`);
  const header = new CollapsedLine(
    left,
    right,
    pad,
    theme,
    !view.open && live,
    view.open ? "▾" : live ? undefined : "▸",
  );
  const lines = withSpacer ? ["", ...header.render(width)] : [...header.render(width)];
  if (!view.open) return lines;
  if (view.expanded) {
    const text = extractThinkingText(message as any) ?? "";
    view.markdown ??= {};
    lines.push(...cachedThinkingMarkdown(view.markdown, text, pad, theme).render(width));
  } else {
    const text = extractThinkingText(message as any) ?? "";
    const preview = new CollapsedLine(
      quiet(theme, thinkingPreview(text, 240)),
      dim(theme, formatCharCount(text.length)),
      pad,
      theme,
      live,
    );
    lines.push(...preview.render(width));
  }
  // The footer is a control, not a second clock: the header already carries
  // the block's time, so the close row stays as short as the sample block.
  const footer = new CollapsedLine(quiet(theme, "Collapse"), "", pad, theme, false, "▴");
  lines.push(...footer.render(width));
  return lines;
}

function buildStandaloneLines(row: any, width: number, pi?: ExtensionAPI): string[] | undefined {
  if (!standaloneCandidate(row, pi)) return undefined;
  const message = row.lastMessage;
  const lines = standaloneBlockLines(row, message, width, pi, true);
  if (!lines) return undefined;
  // Pi's AssistantMessageComponent wraps a tool-less message in OSC 133
  // zone marks. Replacing its lines must not silently drop shell-integration
  // boundaries (same positions, zero display width).
  const content = (message as { content?: Array<{ type?: unknown }> })?.content;
  if (!Array.isArray(content) || !content.some((part) => part?.type === "toolCall")) {
    lines[0] = "\x1b]133;A\x07" + lines[0];
    lines[lines.length - 1] = "\x1b]133;B\x07\x1b]133;C\x07" + lines[lines.length - 1];
  }
  return lines;
}

/** Rendered span shared by the mixed block and the inline label swap. */
interface BlockLayout {
  lines: string[];
  /** Displayed y of the first replaced/inserted line. */
  start: number;
  /** Displayed y just past the inserted lines (open block/footer or preview). */
  end: number;
  /** Displayed y minus native y for clicks below the replaced span. */
  delta: number;
  /** Native label-line y values (closed inline view only). */
  labels: number[];
}

/** A thinking row followed by prose still wears the same block shape: the
 *  block replaces EVERY hidden label of the message, including the spacers
 *  between multiple thinking runs, and the prose stays mounted below. */
function standaloneMixedLayout(
  row: any,
  width: number,
  pi: ExtensionAPI,
  renderOrig: () => string[],
): BlockLayout | undefined {
  try {
    if (!standaloneMixedCandidate(row, pi)) return undefined;
    const message = row.lastMessage;
    const native = renderOrig();
    if (!Array.isArray(native)) return undefined;
    const pad = rowOutputPad(row, pi);
    const found = findLabelLines(native, row?.hiddenThinkingLabel, pad);
    if (found.length === 0) return undefined;
    const first = found[0]!.index;
    const last = found[found.length - 1]!.index;
    const block = standaloneBlockLines(row, message, width, pi, false);
    if (!block || block.length === 0) return undefined;
    return {
      lines: [...native.slice(0, first), ...block, ...native.slice(last + 1)],
      start: first,
      end: first + block.length,
      delta: block.length - (last - first + 1),
      labels: [],
    };
  } catch {
    return undefined;
  }
}

/** A row wearing our standalone label that the block cannot honor: prose
 *  and/or Pi's own abort/error line stay mounted below it, so replacing
 *  the row would hide user-visible content. Clicks cycle only the label
 *  line (label → preview → full → label) instead of falling through to Pi
 *  native full-text on the first click; everything else renders natively. */
function standaloneInlineApplicable(row: any, pi?: ExtensionAPI): boolean {
  try {
    if (!row || typeof row !== "object") return false;
    if (pi && !isHiddenThinking(pi)) return false;
    if (isRowLiveHosted(row)) return false;
    if (!rowHasStandaloneLabel(row)) return false;
    if (standaloneCandidate(row, pi)) return false;
    const message = (row as { lastMessage?: unknown }).lastMessage;
    if (!message || typeof message !== "object") return false;
    if ((message as { role?: unknown }).role !== "assistant") return false;
    if (!hasThinkingText(message)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Inline preview swap for an applicable row: Pi's native lines with only
 *  the label line replaced per the view state (closed keeps the label, so
 *  the R9 layout is byte-identical; open swaps in the preview or the full
 *  text). Returns the lines plus the swapped span for click routing, or
 *  undefined to fall back to stock + rail. */
function oscMarkers(line: string): { leading: string; trailing: string } {
  const re = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
  const found: Array<{ start: number; end: number; text: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    found.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
    if (match[0].length === 0) re.lastIndex++;
  }
  let headEnd = 0;
  let leading = "";
  for (const marker of found) {
    if (marker.start !== headEnd) break;
    leading += marker.text;
    headEnd = marker.end;
  }
  let tailStart = line.length;
  let trailing = "";
  for (let i = found.length - 1; i >= 0; i--) {
    const marker = found[i]!;
    if (marker.end !== tailStart || marker.start < headEnd) break;
    trailing = marker.text + trailing;
    tailStart = marker.start;
  }
  return { leading, trailing };
}

function standaloneInlineRender(
  row: any,
  width: number,
  pi: ExtensionAPI,
  renderOrig: () => string[],
): BlockLayout | undefined {
  try {
    if (!standaloneInlineApplicable(row, pi)) return undefined;
    const message = (row as { lastMessage?: unknown }).lastMessage as {
      role?: unknown; content?: unknown; stopReason?: unknown;
    };
    const pad = rowOutputPad(row, pi);
    const view = standaloneView(row, message);
    // Closed streaming inline rows still breathe: refresh the label so the
    // wheel/elapsed clock advance between model deltas.
    if (!view.open && (row as { isStreaming?: unknown }).isStreaming === true) {
      writeStandaloneLabel(row, message, width, pad, Date.now(), pi);
    }
    const lines = railLines(renderOrig(), row, pi);
    const found = findLabelLines(lines, row?.hiddenThinkingLabel, pad);
    if (found.length === 0) return undefined;
    const first = found[0]!.index;
    const last = found[found.length - 1]!.index;
    const labels = found.map((line) => line.index);
    if (!view.open) {
      return { lines, start: first, end: first + 1, delta: 0, labels };
    }
    const text = extractThinkingText(message);
    if (!text) return undefined;
    const theme = activeTheme() ?? plainTheme;
    const streaming = !messageComplete(message) ||
      (row as { isStreaming?: unknown }).isStreaming === true;
    let swap: readonly string[];
    if (view.expanded) {
      view.markdown ??= {};
      swap = cachedThinkingMarkdown(view.markdown, text, pad, theme).render(width);
    } else {
      const preview = new CollapsedLine(
        quiet(theme, thinkingPreview(text, 240)),
        dim(theme, formatCharCount(text.length)),
        pad,
        theme,
        streaming,
      );
      swap = preview.render(width);
    }
    // Preserve OSC 133 zone markers carried by the label lines (a message
    // whose last block is thinking carries its zone end on the last line).
    const leading = oscMarkers(lines[first] ?? "").leading;
    const trailing = oscMarkers(lines[last] ?? "").trailing;
    const replacement = [...swap];
    if (leading && replacement.length > 0) replacement[0] = leading + replacement[0];
    if (trailing && replacement.length > 0) replacement[replacement.length - 1] += trailing;
    return {
      lines: [...lines.slice(0, first), ...replacement, ...lines.slice(last + 1)],
      start: first,
      end: first + replacement.length,
      delta: replacement.length - (last - first + 1),
      labels: [],
    };
  } catch {
    return undefined;
  }
}

function requestRowRender(): void {
  try {
    (capturedTui as { requestRender?: () => void } | undefined)?.requestRender?.();
  } catch {
    // Cosmetic only.
  }
}

/** Repaint streaming standalone blocks from the 80ms breather. Without
 *  this the wheel and elapsed time freeze between model deltas. */
export function pokeStandaloneRows(): boolean {
  try {
    const live = liveRows.some((row) =>
      (standaloneCandidate(row) || standaloneInlineApplicable(row, undefined)) &&
      hasProseAfterThinking((row as { lastMessage?: unknown }).lastMessage) === false &&
      (row as { isStreaming?: unknown }).isStreaming === true);
    if (live) requestRowRender();
    return live;
  } catch {
    return false;
  }
}

const RAILED = Symbol("collapseRowRail");

interface RailShadow {
  shadowRender: (width: number) => string[];
  originalRender: unknown;
  shadowHandle?: (event: any) => unknown;
  originalHandle?: unknown;
  pi?: ExtensionAPI;
}
/** The exact shadow functions installed per row, so a Pi rebuild that
 *  replaces them can be detected and healed instead of trusting the marker. */
const railShadows = new WeakMap<object, RailShadow>();

/** Shadow one row's render so its thinking line joins the run's left margin.
 *  Instance-only and fail-open: the shadow keeps calling the row's own
 *  render and only edits the line that is exactly this row's label. */
export function installRowRail(row: unknown, pi: ExtensionAPI): boolean {
  try {
    if (!row || typeof row !== "object") return false;
    const target = row as Record<string | symbol, unknown> & { render?: unknown };
    // Patch the stock label region even if the instance shadow is already
    // installed: a Pi rebuild can replace the child callback at any time.
    installStandaloneRegion(row, pi);
    const prior = railShadows.get(row);
    const currentRender = target.render;
    const currentHandle = target.handleMouse;
    const renderIntact = !!prior && currentRender === prior.shadowRender;
    const handleIntact = !!prior && currentHandle === prior.shadowHandle;
    const samePi = !prior || prior.pi === pi;
    if (target[RAILED] === true && renderIntact && handleIntact && samePi) return false;
    const renderBase = renderIntact ? prior!.originalRender : currentRender;
    if (typeof renderBase !== "function") return false;
    const orig = renderBase.bind(row);
    const shadowRender = (width: number): string[] => {
      maybeRelabel(row, pi);
      healPartialDetachedRow(row);
      const block = standaloneLines(row, width, pi);
      if (block) return block;
      const mixed = standaloneMixedLayout(row, width, pi, () => orig(width));
      if (mixed) return mixed.lines;
      const inline = standaloneInlineRender(row, width, pi, () => orig(width));
      if (inline) return inline.lines;
      standaloneViews.delete(row);
      const lines = orig(width);
      return railLines(lines, row, pi);
    };
    target.render = shadowRender;
    // A standalone block is all ours: the row's stock MouseRegion would
    // expand the thinking text on the first click. Route header / preview /
    // footer clicks to the block's own depth instead. A labeled row the
    // block cannot honor (prose and/or Pi's own abort/error line stay
    // mounted) keeps Pi's native render, but its label line still cycles
    // label → preview → full; everything else keeps the native handler.
    const handleBase = handleIntact ? prior!.originalHandle : currentHandle;
    let shadowHandle: ((event: any) => unknown) | undefined;
    if (typeof handleBase === "function") {
      const handle = handleBase.bind(row);
      shadowHandle = (event: any): unknown => {
        if (event?.type !== "click" || event?.button !== "left") {
          return handle(event);
        }
        const width = typeof event.width === "number" ? event.width : (currentColumns() ?? 80);
        const translateBelow = (layout: BlockLayout, y: number): unknown =>
          layout.delta !== 0
            ? handle({ ...(event as Record<string, unknown>), y: y - layout.delta })
            : handle(event);
        if (!standaloneCandidate(row, pi)) {
          const mixed = standaloneMixedLayout(row, width, pi, () => orig(width));
          if (mixed) {
            const y = typeof event.y === "number" ? event.y : -1;
            const view = standaloneView(row, (row as any)?.lastMessage);
            const headerY = mixed.start;
            const footerY = mixed.end - 1;
            if (!view.open) {
              if (y < headerY) return { handled: true };
              if (y === headerY) {
                view.open = true;
                view.expanded = false;
                requestRowRender();
                return { handled: true };
              }
              return y >= mixed.end ? translateBelow(mixed, y) : handle(event);
            }
            if (y === headerY || y === footerY) {
              view.open = false;
              view.expanded = false;
              requestRowRender();
              return { handled: true };
            }
            if (y > headerY && y < footerY) {
              view.expanded = !view.expanded;
              requestRowRender();
              return { handled: true };
            }
            if (y >= mixed.end) return translateBelow(mixed, y);
            return { handled: true };
          }
          const inline = standaloneInlineRender(row, width, pi, () => orig(width));
          if (!inline) return handle(event);
          const y = typeof event.y === "number" ? event.y : -1;
          const view = standaloneView(row, (row as any)?.lastMessage);
          if (!view.open) {
            if (inline.labels.includes(y)) {
              view.open = true;
              view.expanded = false;
              requestRowRender();
              return { handled: true };
            }
            return y >= inline.end ? translateBelow(inline, y) : handle(event);
          }
          if (y >= inline.start && y < inline.end) {
            if (!view.expanded) {
              view.expanded = true;
            } else {
              view.open = false;
              view.expanded = false;
            }
            requestRowRender();
            return { handled: true };
          }
          // Lines below an expanded inline preview are shifted by the splice
          // delta; translate back to Pi's native child coordinates.
          return y >= inline.end ? translateBelow(inline, y) : handle(event);
        }
        const lines = standaloneLines(row, width, pi);
        if (!lines) return handle(event);
        const y = typeof event.y === "number" ? event.y : -1;
        const view = standaloneView(row, (row as any)?.lastMessage);
        if (!view.open) {
          if (y === 0) return { handled: true };
          if (y === 1) {
            view.open = true;
            view.expanded = false;
            requestRowRender();
            return { handled: true };
          }
          return handle(event);
        }
        // Line 0 is the blank spacer Pi keeps above a thinking row; line 1
        // is the header. Clicking either the header or the footer closes.
        const headerY = 1;
        const last = lines.length - 1;
        if (y === 0 || y === headerY || y === last) {
          view.open = false;
          view.expanded = false;
          requestRowRender();
          return { handled: true };
        }
        if (y > headerY && y < last) {
          view.expanded = !view.expanded;
          requestRowRender();
          return { handled: true };
        }
        return handle(event);
      };
      target.handleMouse = shadowHandle;
    } else if (handleIntact) {
      shadowHandle = prior!.shadowHandle;
    }
    railShadows.set(row, {
      shadowRender,
      originalRender: renderBase,
      shadowHandle,
      originalHandle: handleBase,
      pi,
    });
    target[RAILED] = true;
    return true;
  } catch {
    return false;
  }
}

/** Every assistant row under this subtree, in render order. */
function collectRows(node: unknown, out: unknown[]): void {
  if (!node || typeof node !== "object") return;
  if (isThinkingRow(node)) {
    out.push(node);
    return;
  }
  const children = (node as { children?: unknown }).children;
  if (Array.isArray(children)) {
    for (const child of children) collectRows(child, out);
  }
}

/** Label every row from its own message. Idempotent: rows already labeled
 *  for their current message are skipped, so repeated passes are cheap and
 *  a clobbered row heals on the next pass. Returns rows newly labeled. */
export function reconcileThinkingLabels(pi: ExtensionAPI): number {
  try {
    if (!isHiddenThinking(pi)) {
      walkStatus = "idle (thinking visible)";
      return 0;
    }
    if (!capturedTui || !Array.isArray((capturedTui as { children?: unknown }).children)) {
      walkStatus = "inactive (no TUI handle)";
      return 0;
    }
    refreshThinkingRows();
    const rows = rowCache;
    if (rows.length === 0) {
      walkStatus = "inactive (no rows found)";
      return 0;
    }
    const width = currentColumns();
    const pad = liveOutputPad(pi);
    let labeled = 0;
    for (const row of rows) {
      try {
        const message = row.lastMessage as { role?: unknown; content?: unknown };
        if (message?.role !== "assistant") continue;
        if (isRowLiveHosted(row)) continue;
        const streaming = rowIsStreaming(row);
        // Keep the old ownership rule for marked/streaming rows; a stale
        // standalone label only counts when the row is still structurally
        // eligible (never on prose or an unsafe stop).
        const standalone = standaloneMessages.has(message as object) || streaming ||
          (rowHasStandaloneLabel(row) && (standaloneEligible(row, pi) || standaloneMixedEligible(row, pi)));
        if (standalone) setStandaloneThinking(message, true);
        // Cache hit first: a steady row costs one WeakMap read per pass, not
        // a rail install. Verify the actual label too: an external Pi rebuild
        // can clobber it at the same width/pad.
        const cached = labeledFor.get(row);
        if (!standalone && cached && cached.message === message &&
            cached.width === width && cached.pad === pad &&
            cached.standalone === false && cached.label === row.hiddenThinkingLabel) continue;
        installRowRail(row, pi);
        if (standalone) {
          writeStandaloneLabel(row, message, width, pad, undefined, pi);
          labeledFor.set(row, { message, width, pad, label: row.hiddenThinkingLabel, standalone: true });
          labeled++;
          continue;
        }
        const thinking = extractThinkingText(message);
        if (!thinking) {
          labeledFor.set(row, { message, width, pad, label: row.hiddenThinkingLabel, standalone: false });
          continue;
        }
        const label = thinkingLabelForWidth(thinking, width, pad);
        if (row.hiddenThinkingLabel !== label) writeLabel(row, label);
        try { standaloneOwned.delete(row); } catch { /* cosmetic */ }
        noteCollapseManagedRow(row, message);
        labeledFor.set(row, { message, width, pad, label: row.hiddenThinkingLabel, standalone: false });
        labeled++;
      } catch {
        // One hostile row must not stop labels for the rest.
        continue;
      }
    }
    walkStatus = `active (${rows.length} row(s))`;
    return labeled;
  } catch {
    walkStatus = "inactive (walk failed)";
    return 0;
  }
}

/** Streaming relabel window: a live row's block refreshes at most this
 *  often. Reads as smooth elapsed time (~10 updates/s) without relabeling
 *  on every token, which would rebuild the row's children each delta. */
const STREAM_LABEL_MS = 100;

/** Last live relabel per row, so a brand-new row writes immediately (no
 *  stock "Thinking..." frame) and later deltas coalesce. */
let streamLabelAt = new WeakMap<object, number>();

/** Live-block writes since activation, for `/collapse`. A number that
 *  stays at 0 while a model thinks means the streaming path is not firing. */
let streamWrites = 0;

export function streamStatus(): string {
  return `${streamWrites} live write(s)`;
}

/** Relabel live rows while their thinking streams.
 *
 * Pi renders NO thinking region until a block has non-empty text
 * (`if (thinkingBlocks.length === 0) continue`), so before the first token
 * there is nothing to label — and once text exists, waiting for a settle
 * event would flash the stock `Thinking...`. This writes our preview (with
 * its live char count) on the delta instead, throttled per row.
 *
 * Rows are matched by their OWN `isStreaming` flag, never by event
 * identity: extension handlers can run before interactive-mode applies the
 * delta, so `row.lastMessage` is then one delta behind `event.message` and
 * an identity check would silently never match (the stock label would stay
 * up for the whole thinking phase). The label is computed from the row's
 * own message for the same reason — it is the row's truth, and it can never
 * label one row with another row's text.
 *
 * Labels written here are deliberately NOT cached in `labeledFor`: the
 * settle pass must recompute from the final text, so the count lands
 * exactly even when the last delta was throttled away. Returns rows
 * written. */
export function reconcileStreamingLabel(
  pi: ExtensionAPI,
  message?: unknown,
  now = Date.now(),
): number {
  try {
    if (!isHiddenThinking(pi)) return 0;
    if (!capturedTui || !Array.isArray((capturedTui as { children?: unknown }).children)) return 0;
    // The per-delta path must not walk the transcript. Event/settle walks
    // refresh `liveRows`; here we touch only the rows that can be live now.
    const isLive = (row: unknown): boolean => {
      if (!isThinkingRow(row)) return false;
      const own = (row as { lastMessage?: unknown }).lastMessage;
      return (row as { isStreaming?: unknown }).isStreaming === true ||
        (message !== undefined && own === message);
    };
    let candidates = liveRows.filter(isLive);
    if (message != null) {
      // A text-only message has no thinking row worth finding. Cheap
      // yes/no check: this runs on every delta.
      if (!hasThinkingText(message) && candidates.length === 0) return 0;
      const found = rowByMessage.get(message as object);
      if (found && isLive(found) && !candidates.includes(found)) candidates.push(found);
      if (candidates.length === 0) {
        // The row may have mounted after the last scan, or its isStreaming
        // flag is a delta behind. Retry the scan sparingly (not per token).
        const lastScan = scannedFor.get(message as object);
        if (lastScan === undefined || now - lastScan >= 200) {
          scannedFor.set(message as object, now);
          refreshThinkingRows();
          candidates = liveRows.filter(isLive);
          const late = rowByMessage.get(message as object);
          if (late && isLive(late) && !candidates.includes(late)) candidates.push(late);
        }
      }
    } else if (candidates.length === 0) {
      // Deferred/settle pass: the scheduled caller refreshes first, but a
      // direct call (tests, a late mount) still finds the live row once.
      refreshThinkingRows();
      candidates = liveRows.filter(isLive);
    }
    const width = currentColumns();
    const pad = liveOutputPad(pi);
    let written = 0;
    for (const row of candidates) {
      try {
      if (!isThinkingRow(row)) continue;
      if (isRowLiveHosted(row)) {
        // The run's trace owns the live preview; an empty hidden label makes
        // Pi render no separate row at all (no line, no spacer).
        if (row.hiddenThinkingLabel !== "") {
          try {
            (row as { setHiddenThinkingLabel: (label: string) => void }).setHiddenThinkingLabel("");
          } catch {
            // The next delta retries.
          }
        }
        continue;
      }
      installRowRail(row, pi);
      const own = row.lastMessage as { role?: unknown; content?: unknown };
      if (own?.role !== "assistant") continue;
      const live = rowIsStreaming(row) || (message !== undefined && own === message);
      if (!live) continue;
      // Match Pi: no thinking region renders without non-empty text, so there
      // is nothing to label and nothing that could flash as stock.
      if (!hasThinkingText(own)) continue;
      const at = streamLabelAt.get(row);
      if (at !== undefined && now - at < STREAM_LABEL_MS) continue;
      streamLabelAt.set(row, now);
      // A streaming thinking with no host is already a collapsed block:
      // spinner + `N thinking` + elapsed time. The text preview is only for
      // a hosted thinking inside an opened run.
      setStandaloneThinking(own, true);
      const before = row.hiddenThinkingLabel;
      writeStandaloneLabel(row, own, width, pad, now, pi);
      labeledFor.delete(row);
      if (row.hiddenThinkingLabel !== before) {
        streamWrites++;
        written++;
      }
      } catch {
        // One malformed row skips; the rest still stream.
        continue;
      }
    }
    return written;
  } catch {
    return 0;
  }
}

/** The invisible widget whose factory smuggles out the live TUI handle.
 *  Renders nothing; exists only so `captureWalkerTui` runs. */
export function walkerWidget(): Component {
  return new Container();
}

/** True for a pure standalone block row (no prose/tools): its custom render
 *  ignores Pi's child layout, so wrapper spacer surgery is unnecessary. */
export function isStandaloneBlockRow(row: unknown, pi: ExtensionAPI): boolean {
  try {
    return standaloneCandidate(row, pi) || standaloneMixedCandidate(row, pi);
  } catch {
    return false;
  }
}
