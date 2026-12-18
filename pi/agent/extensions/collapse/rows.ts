// Row painting: one collapsed line per tool, and the stock cell a row opens
// into. Everything here is pure rendering plus the trace registry.
import { Box, Container, MouseRegion, sliceByColumn, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { CollapsedLine, cachedThinkingMarkdown, italicText, quietText, themeFingerprint } from "./line.js";
export { CollapsedLine };
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  keyHint,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { WHEEL_FRAMES, WHEEL_MS, argsTextChars, bashSegments, extraArgPairs, fallbackArgsText, formatCharCount, formatRunDuration, genericToolRow, labelBudget, lsParts, previewLines, readLineParts, searchParts, splitDirBase, summarizeBashCommand, summarizeRun, textCharCount, wheelFrameAt, type BashSegment, type GenericPair } from "./logic.js";
/** Re-exported so the wheel-test surface keeps its path (rows.ts owns the
 *  timer quantum BREATHE_MS; the frames live on the shared leaf). */
export { WHEEL_FRAMES };
import { currentColumns, isHiddenThinking, liveOutputPad } from "./settings.js";
import {
  isRunHidden,
  isSpinningLiveItem,
  liveThinkingRevision,
  runThinkingCount,
  runThinkingItems,
  runThinkingLive,
  runThinkingSpan,
  thinkingRowPreview,
  type ThinkingItem,
} from "./detach.js";
import {
  clearEntryTimers,
  entryIsLive,
  isRunOpen,
  runHasLive,
  bumpRun,
  runRevision,
  toggleRunOpen,
  traceEntries,
  traceOwnerId,
  traceOwnerPoke,
  tracePokeOwner,
  traceRunSummary,
  traceRuns,
  traceSync,
  traceUpsert,
  type CollapseSlots,
  type CollapseState,
  type TraceEntry,
} from "./trace.js";

const COUNT_GAP = 2;
const EMPTY_IDS: readonly string[] = [];
const EMPTY_LINES: string[] = [];

/** Working-spinner quantum: Pi Loader's own 80ms cadence and braille frames.
 *  Same speed, arbitrary phase — see the note on breatheFrame. */
export const BREATHE_MS = WHEEL_MS;
/** Minimum gap between stream-only repaints of one run. */
const PAINT_MIN_MS = 70;
/** Frame at a given moment: absolute wall-clock grid, no epoch, no tracking.
 *  Phase lockstep with Pi's Working spinner was tried across r66-r72 and
 *  abandoned: the tick phase is not observable through the extension API,
 *  run-boundary events do not fire reliably in harness-driven flows (so no
 *  anchor survives a session), and render-load jitter scatters the repaint
 *  phases a tracker would need. Same glyphs at the same cadence, each
 *  spinner on its own phase — occasionally aligned, never wrong-speed.
 *  The math lives on the shared leaf so labels and rows cannot drift. */
export const breatheFrame = wheelFrameAt;
/** Working wheel for live rows: Pi Loader's braille frames, accent, fixed
 *  width so the count never shifts. Shape motion carries the animation. */
export function breatheWheel(nowMs?: number): string {
  return WHEEL_FRAMES[breatheFrame(nowMs)]!;
}

function countSuffix(theme: Theme, state: CollapseState): string {
  if (state?.count == null) return "";
  return theme.fg("dim", formatCharCount(state.count));
}

function toolHead(theme: Theme, label: string, isError: boolean): string {
  // NB: theme.style, not theme.bold — theme.bold goes through chalk, whose
  // own color detection can be level 0 (no output) while Pi's pipeline still
  // emits colors. style() uses the same pipeline as theme.fg(). Accent
  // carries the head for terminals that render SGR-1 weight indistinguishably.
  return isError
    ? theme.style(label, { fg: "error", bold: true })
    : theme.style(label, { fg: "accent", bold: true });
}

function readLeft(theme: Theme, args: any, isError: boolean): string {
  const parts = readLineParts(args ?? {});
  const dir = parts.dir ? theme.fg("dim", parts.dir) : "";
  // Three-level ramp: bold = identity (the tool), plain = the one specific
  // thing acted on, dim = everything else (dirs, ranges, sizes).
  const base = parts.base ?? "";
  const range = parts.range ? theme.fg("dim", parts.range) : "";
  return `${toolHead(theme, "read ", isError)}${dir}${base}${range}`;
}

function pathLeft(theme: Theme, name: string, rawPath: unknown, isError: boolean): string {
  const { dir, base } = splitDirBase(typeof rawPath === "string" ? rawPath : "");
  const dirStyled = dir ? theme.fg("dim", dir) : "";
  return `${toolHead(theme, `${name} `, isError)}${dirStyled}${base}`;
}

function renderBashSegment(theme: Theme, segment: BashSegment): string {
  switch (segment.kind) {
    case "space":
      return " ";
    case "op":
    case "dim":
      return theme.fg("dim", segment.text);
    case "accent":
      return theme.style(segment.text, { fg: "accent", bold: true });
    case "cmd":
      return theme.style(segment.text, { bold: true });
    case "plain":
      return segment.text;
    case "path":
      return `${segment.dir ? theme.fg("dim", segment.dir) : ""}${segment.base}`;
  }
}

/** Tokenized command per args object: the command/args identity is stable
 *  for a settled call, and a run repaint must not re-tokenize every bash
 *  row (the 2KB-command path measured ~0.9ms per row per paint). Styling
 *  stays per paint because the theme can change. Weak keys: streaming args
 *  objects die with their delta. */
const bashShapeCache = new WeakMap<object, { summary: string; segments: BashSegment[] }>();
function bashShape(args: any): { summary: string; segments: BashSegment[] } {
  const command = typeof args?.command === "string" ? args.command : "";
  const key = args && typeof args === "object" ? (args as object) : undefined;
  if (key) {
    const hit = bashShapeCache.get(key);
    if (hit) return hit;
  }
  const summary = summarizeBashCommand(command);
  const shape = { summary, segments: summary ? bashSegments(summary) : [] };
  if (key) bashShapeCache.set(key, shape);
  return shape;
}

function shellLeft(theme: Theme, prompt: string, args: any, isError: boolean): string {
  const { summary, segments } = bashShape(args);
  // The prompt is the tool: accent + bold, and nothing else. The command
  // words are bold, path leaves plain, and the syntax between them dim.
  const head = toolHead(theme, prompt, isError);
  const body = summary
    ? segments.map((segment) => renderBashSegment(theme, segment)).join("")
    : theme.fg("dim", "…");
  const timeout =
    typeof args?.timeout === "number" ? theme.fg("dim", ` (timeout ${args.timeout}s)`) : "";
  return `${head} ${body}${timeout}`;
}

function searchLeft(theme: Theme, name: string, args: any, isError: boolean): string {
  const parts = searchParts(args ?? {});
  const pattern = parts.pattern ? parts.pattern : theme.fg("dim", "…");
  const scope = parts.path ? ` ${theme.fg("dim", parts.path)}` : "";
  return `${toolHead(theme, `${name} `, isError)}${pattern}${scope}`;
}

function lsLeft(theme: Theme, args: any, isError: boolean): string {
  const { path } = lsParts(args ?? {});
  const dir = path ? theme.fg("dim", path) : theme.fg("dim", ".");
  return `${toolHead(theme, "ls ", isError)}${dir}`;
}

/** Truncate to a visible width, keeping the head (a pair's `key=` must
 *  survive; only its value may be cut). */
function truncateEndWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth < 4) return sliceByColumn(text, 0, maxWidth, true);
  return `${sliceByColumn(text, 0, maxWidth - 1, true)}…`;
}

/** Room for a row's left side: the same column arithmetic CollapsedLine
 *  uses, so the label and the count agree on the right edge. */
function rowBudget(pi: ExtensionAPI, count = "", live = false, pad = liveOutputPad(pi)): number {
  // With outputPad=0 a live row still draws the wheel in column 1; the label
  // budget assumed no prefix, so subtract that cell for live rows.
  const prefixExtra = live && pad === 0 ? 1 : 0;
  return Math.max(16, labelBudget(currentColumns(), pad) - visibleWidth(count) - COUNT_GAP - prefixExtra);
}

/** Append `pairs` after `head`, filling to `budget`: whole pairs while they
 *  fit, then the head of the next value (never mid-key); a three-character
 *  stub reads worse than an ellipsis, so stop short instead. `cut` reports
 *  that some of the pairs are not on the row. */
function fillPairs(
  theme: Theme,
  head: string,
  pairs: readonly GenericPair[],
  budget: number,
): { text: string; cut: boolean } {
  let text = head;
  let used = visibleWidth(text);
  for (const pair of pairs) {
    const plain = `${pair.key}=${pair.value}`;
    const width = visibleWidth(plain);
    if (used + 1 + width <= budget) {
      text += ` ${theme.fg("dim", plain)}`;
      used += 1 + width;
      continue;
    }
    const room = budget - used - 1;
    if (room >= 12) text += ` ${theme.fg("dim", truncateEndWidth(plain, room))}`;
    else if (used + 1 <= budget) text += theme.fg("dim", "…");
    return { text, cut: true };
  }
  return { text, cut: false };
}

/** Row text for a tool that ships no collapse renderer (extension tools,
 *  MCP tools): the argument that names the subject (plain), then every other
 *  argument as a dim `key=value` pair, filled to the row budget and cut at
 *  the end of the last value. */
const genericRowCache = new WeakMap<object, ReturnType<typeof genericToolRow>>();
function genericRowFor(args: any): ReturnType<typeof genericToolRow> {
  if (args && typeof args === "object") {
    const hit = genericRowCache.get(args as object);
    if (hit) return hit;
    const row = genericToolRow(args);
    genericRowCache.set(args as object, row);
    return row;
  }
  return genericToolRow(args);
}

function genericLeft(
  theme: Theme,
  name: string,
  args: any,
  isError: boolean,
  budget: number,
): { text: string; cut: boolean } {
  const row = genericRowFor(args);
  const head = toolHead(theme, row.primary ? `${name} ` : name, isError);
  return fillPairs(theme, `${head}${row.primary}`, row.pairs, budget);
}

/** Row text for any tool: the hand-tuned renderer when we have one, the
 *  generic row otherwise. While a call is live, a hand-tuned row also streams
 *  the arguments its summary hides (`cut` says some did not fit). */
function makeLeftFor(
  name: string,
  theme: Theme,
  args: any,
  isError: boolean,
  budget: number,
  live = false,
): { text: string; cut: boolean } {
  const known = builtinTools[name];
  if (!known) return genericLeft(theme, name, args, isError, budget);
  const base = known.left(theme, args, isError);
  // A live row streams what its summary hides; a settled row keeps the calm
  // one-liner (the result count then says all there is to say).
  if (!live) return { text: base, cut: false };
  return fillPairs(theme, base, extraArgPairs(args, known.shown), budget);
}

/** One built-in tool: how to create the stock definition, how to summarize
 *  its call, and which arguments that summary already shows. Keeping these
 *  together means a tool cannot drift between registration and rendering. */
interface BuiltinTool {
  create: (cwd: string) => any;
  left: (theme: Theme, args: any, isError: boolean) => string;
  shown: readonly string[];
}

export const builtinTools: Record<string, BuiltinTool> = {
  read: {
    create: createReadToolDefinition,
    left: readLeft,
    shown: ["path", "file_path", "offset", "limit"],
  },
  bash: {
    create: createBashToolDefinition,
    left: (t, a, e) => shellLeft(t, "$", a, e),
    shown: ["command", "timeout"],
  },
  powershell: {
    create: createPowerShellToolDefinition,
    left: (t, a, e) => shellLeft(t, "PS>", a, e),
    shown: ["command", "timeout"],
  },
  edit: {
    create: createEditToolDefinition,
    left: (t, a, e) => pathLeft(t, "edit", a?.path, e),
    shown: ["path"],
  },
  write: {
    create: createWriteToolDefinition,
    left: (t, a, e) => pathLeft(t, "write", a?.path, e),
    shown: ["path"],
  },
  grep: {
    create: createGrepToolDefinition,
    left: (t, a, e) => searchLeft(t, "grep", a, e),
    shown: ["pattern", "path"],
  },
  find: {
    create: createFindToolDefinition,
    left: (t, a, e) => searchLeft(t, "find", a, e),
    shown: ["pattern", "path"],
  },
  ls: {
    create: createLsToolDefinition,
    left: lsLeft,
    shown: ["path"],
  },
};

function normalizedOutputPad(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/** The rendering context usually knows its own pad; only fall back to reading
 *  Pi settings when the host omitted it. */
function contextOutputPad(context: any, pi: ExtensionAPI): number {
  const own = context?.outputPad;
  if (typeof own === "number" && Number.isFinite(own) && own >= 0) return Math.floor(own);
  return liveOutputPad(pi);
}

/** Stock content for one opened trace row, boxed like Pi's own section. The
 *  row's own original renderers run against its own persistent state, so
 *  reuse chains (bash timers, edit previews) behave exactly as stock. */
function buildOpenedRow(
  entry: TraceEntry,
  theme: Theme,
  ownerCtx: any,
  expanded: boolean,
): Component {
  const needsBox = (entry.original.renderShell ?? "default") !== "self";
  const outputPad = normalizedOutputPad(ownerCtx?.outputPad, 1);
  const fake = {
    ...ownerCtx,
    outputPad,
    cwd: ownerCtx?.cwd ?? process.cwd(),
    args: entry.args,
    state: entry,
    // Every opened row must render as ITSELF: the owner context belongs to
    // the run's first tool, and stock renderers read toolCallId (e.g. for
    // per-call timing/details).
    toolCallId: entry.id,
    lastComponent: entry.collapseCall,
    isPartial: entry.isPartial,
    isError: entry.isError,
    // The owner context carries the FIRST row's duration. Every opened row
    // must read its own tool event, or each bash result says `Took 0.0s`
    // whenever the run owner happened to be fast (or missing a duration).
    durationMs: entry.durationMs,
    // Without an observed start the original renderCall would stamp
    // startedAt at expand time — after endedAt — yielding a negative
    // duration. Suppress it: no start means no duration line.
    executionStarted: entry.executionStarted && entry.startedAt !== undefined,
    argsComplete: entry.argsComplete,
    expanded,
    invalidate: () => tracePokeOwner(traceEntries.get(entry.id)?.runId ?? entry.runId),
  };
  const callInner =
    entry.original.renderCall(entry.args, theme, fake) ?? new Text("", 0, 0);
  entry.collapseCall = callInner;
  if (!needsBox) {
    // Self-shell tools (edit) compose call and result inside Pi's own
    // container, and their renderers are STATEFUL ACROSS THE PAIR: edit's
    // renderResult writes the diff into the call component stashed in
    // context.state and rebuilds it (its own output is usually empty).
    // Skipping the result renderer therefore loses the diff entirely —
    // expanding shows a bare header.
    if (!entry.hasResult) return callInner;
    const resultInner =
      entry.original.renderResult(
        entry.result,
        { expanded, isPartial: entry.isPartial },
        theme,
        { ...fake, lastComponent: entry.collapseResult },
      ) ?? new Text("", 0, 0);
    entry.collapseResult = resultInner;
    const self = new Container();
    self.addChild(callInner);
    self.addChild(resultInner);
    return self;
  }
  const box = stockBox(theme, entry, entry.isPartial, entry.isError, outputPad);
  box.clear();
  box.addChild(callInner);
  if (entry.hasResult) {
    const resultInner =
      entry.original.renderResult(
        entry.result,
        { expanded, isPartial: entry.isPartial },
        theme,
        { ...fake, lastComponent: entry.collapseResult },
      ) ?? new Text("", 0, 0);
    entry.collapseResult = resultInner;
    box.addChild(resultInner);
  }
  return box;
}

/** Right column while a call is live: the argument text written so far.
 *  Dim like settled counts — the wheel in column 1 is the live signal. */
export function liveCountSuffix(theme: Theme, chars: number): string {
  return chars > 0 ? theme.fg("dim", formatCharCount(chars)) : "";
}

/** Whole-block span: the first visible tool call or thinking block through
 *  the last tool result or completed thinking. A live call starts when it
 *  first renders (arguments can stream long before execution); a thinking
 *  lead or tail extends the same span. */
function runSpan(runId: number): { startedAt?: number; endedAt?: number } {
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  for (const id of traceRuns.get(runId) ?? []) {
    const entry = traceEntries.get(id);
    if (!entry) continue;
    // A live call starts at its first visible frame (arguments can stream
    // for a long time before execution starts); history uses its recovered
    // window instead, never this rebuild's wall clock.
    const starts = [
      entry.startedAt,
      entry.history ? undefined : entry.firstSeenAt,
    ];
    for (const at of starts) {
      if (typeof at === "number") startedAt = startedAt === undefined ? at : Math.min(startedAt, at);
    }
    if (typeof entry.endedAt === "number") {
      endedAt = endedAt === undefined ? entry.endedAt : Math.max(endedAt, entry.endedAt);
    }
  }
  const thinking = runThinkingSpan(runId);
  if (thinking.startedAt !== undefined) {
    startedAt = startedAt === undefined ? thinking.startedAt : Math.min(startedAt, thinking.startedAt);
  }
  if (thinking.endedAt !== undefined) {
    endedAt = endedAt === undefined ? thinking.endedAt : Math.max(endedAt, thinking.endedAt);
  }
  return { startedAt, endedAt };
}

/** Run-level header text: tool counts, thinking count, and any failure count. */
function headerSummary(runId: number, theme: Theme): string {
  const run = traceRunSummary(runId);
  const styled = summarizeRun(run.toolNames, runThinkingCount(runId));
  const summary = styled ? quietText(theme, styled) : "";
  return run.errorCount > 0
    ? `${summary}${summary ? " · " : ""}${italicText(theme, theme.fg("error", `${run.errorCount} error`))}`
    : summary;
}

/** Header/footer right column: elapsed while live, frozen duration settled.
 *  The span includes thinking lead/tail, not just tools. */
function runTimeRight(runId: number, live: boolean, theme: Theme): string {
  const span = runSpan(runId);
  if (!live) {
    const duration = span.startedAt !== undefined && span.endedAt !== undefined && span.endedAt >= span.startedAt
      ? span.endedAt - span.startedAt
      : undefined;
    const text = duration === undefined ? "" : formatRunDuration(duration);
    return text ? theme.fg("dim", text) : "";
  }
  const elapsed = span.startedAt === undefined ? undefined : Date.now() - span.startedAt;
  return elapsed !== undefined && elapsed >= 0 ? theme.fg("dim", formatRunDuration(elapsed)) : "";
}

/** One preview row for a hosted thinking block. */
function addThinkingPreview(
  trace: Container,
  runId: number,
  toolCallId: string,
  item: ThinkingItem,
  theme: Theme,
  pad: number,
): void {
  // A thinking that already grew its own (traced) tool is done: the tool
  // row spins, this preview settles to the rail.
  const thinkingLive = isSpinningLiveItem(item);
  item.markdown ??= {};
  const thinkingRow = item.open
    ? cachedThinkingMarkdown(item.markdown, item.text, pad, theme)
    : new CollapsedLine(thinkingRowPreview(theme, item.text), theme.fg("dim", formatCharCount(item.text.length)), pad, theme, thinkingLive);
  trace.addChild(
    new MouseRegion(thinkingRow, (event: any) => {
      if (!event || event.type !== "click" || event.button !== "left") return undefined;
      // Per-line expansion: only the clicked thinking opens. Resolve the run
      // through the registry: a re-plan can move the row between paints.
      const liveRun = traceEntries.get(toolCallId)?.runId ?? runId;
      item.open = !item.open;
      bumpRun(liveRun);
      tracePokeOwner(liveRun);
      return { handled: true };
    }),
  );
}

/** The footer closes the run; the up arrow mirrors the open header. */
function addFooter(
  trace: Container,
  runId: number,
  toolCallId: string,
  time: string,
  theme: Theme,
  pad: number,
): void {
  const footer = new CollapsedLine(quietText(theme, "Collapse"), time, pad, theme, false, "▴");
  trace.addChild(
    new MouseRegion(footer, (event: any) => {
      if (!event || event.type !== "click" || event.button !== "left") return undefined;
      const target = traceEntries.get(toolCallId)?.runId ?? runId;
      toggleRunOpen(target);
      tracePokeOwner(target);
      return { handled: true };
    }),
  );
}

/** One collapsed or opened tool row. */
function buildToolRow(
  entry: TraceEntry,
  theme: Theme,
  ownerCtx: any,
  pi: ExtensionAPI,
  piExpanded: boolean,
  pad: number,
): Component {
  if (entry.rowOpen) return buildOpenedRow(entry, theme, ownerCtx, piExpanded);
  const live = entryIsLive(entry);
  const count = countSuffix(theme, entry);
  const textChars = live ? argsTextChars(entry.args) : 0;
  let right = count;
  let left = makeLeftFor(entry.toolName, theme, entry.args, entry.isError, rowBudget(pi, right, live, pad), live);
  if (live && left.cut && textChars > visibleWidth(left.text)) {
    const liveRight = liveCountSuffix(theme, textChars);
    if (liveRight) {
      right = liveRight;
      left = makeLeftFor(entry.toolName, theme, entry.args, entry.isError, rowBudget(pi, right, true, pad), true);
    }
  }
  return new CollapsedLine(left.text, right, pad, theme, live);
}

/** Paint one run into `trace`: header or rows + footer. Re-runs whenever
 *  the owner or the run changes (see buildTrace). */
function paintTrace(trace: Container, runId: number, toolCallId: string, theme: Theme, ownerCtx: any, pi: ExtensionAPI, pad: number): void {
  // A click must act on the run the registry currently assigns: a re-plan
  // can move this tool between paints, and the header closure would then
  // open the old id while the next sync paints the new run closed.
  const liveRun = (): number => traceEntries.get(toolCallId)?.runId ?? runId;
  trace.clear();
  const piExpanded = !!ownerCtx?.expanded;
  const ids = traceRuns.get(runId) ?? [];
  // Walk-visible ownership: the walk matches tools by toolCallId, but this
  // container is the extension's own component — tag it with the run's ids
  // so the detach walk (neighbors, anchors, segment gate) sees the tools.
  (trace as { traceToolIds?: string[] }).traceToolIds = [...ids];
  const summary = headerSummary(runId, theme);
  // Run-level header: every run rests as one line. Click opens the per-row
  // view below. While a tool or thinking is active the resting header carries
  // the live wheel and elapsed time; an open header keeps its arrow and the
  // active rows carry the spinner. Settled runs show the final duration.
  const live = runHasLive(runId);
  const active = live || runThinkingLive(runId);
  // One clock read for the header and footer: the two times can never
  // disagree at a second boundary. The header is not replaced while open;
  // the footer repeats the same value for long blocks.
  const time = runTimeRight(runId, active, theme);
  const toggleHeader = (marker: string | undefined, liveHeader = false): Component => {
    const header = new CollapsedLine(
      summary,
      time,
      pad,
      theme,
      liveHeader,
      marker,
    );
    return new MouseRegion(header, (event: any) => {
      if (!event || event.type !== "click" || event.button !== "left") return undefined;
      const target = liveRun();
      toggleRunOpen(target);
      tracePokeOwner(target);
      return { handled: true };
    });
  };
  if (!isRunOpen(runId)) {
    // The single visible line carries the live wheel while anything in the
    // run is active; when settled it carries the static closed marker.
    trace.addChild(toggleHeader(active ? undefined : "▸", active));
    return;
  }
  // An open run keeps its header at the top: the footer is below every row,
  // so on a long block the close control would otherwise be off-screen. The
  // open header always uses the expanded marker; live spinners belong to the
  // rows that are actually active, never to the control that closes them.
  trace.addChild(toggleHeader("▾"));
  // Replacement for detached Pi thinking rows (fail-open: renders only
  // when the detach pass confirmed this run's rows are gone — a missed
  // detach degrades to the stock Pi row, never a duplicate). One preview
  // row per hosted thinking block, interleaved with the tool rows in
  // transcript order via each thinking's anchor (before/after a tool of
  // this run); unanchored entries keep the legacy top position.
  const toolIds = traceRuns.get(runId) ?? [];
  const inRun = new Set(toolIds);
  const beforeMap = new Map<string, ThinkingItem[]>();
  const afterMap = new Map<string, ThinkingItem[]>();
  const topThinkings: ThinkingItem[] = [];
  if (isRunHidden(runId)) {
    for (const item of runThinkingItems(runId)) {
      if (item.before !== undefined && inRun.has(item.before)) {
        const list = beforeMap.get(item.before) ?? [];
        list.push(item);
        beforeMap.set(item.before, list);
      } else if (item.after !== undefined && inRun.has(item.after)) {
        const list = afterMap.get(item.after) ?? [];
        list.push(item);
        afterMap.set(item.after, list);
      } else {
        topThinkings.push(item);
      }
    }
  }
  for (const item of topThinkings) addThinkingPreview(trace, runId, toolCallId, item, theme, pad);
  for (const id of toolIds) {
    const entry = traceEntries.get(id);
    if (!entry) continue;
    for (const item of beforeMap.get(id) ?? []) addThinkingPreview(trace, runId, toolCallId, item, theme, pad);
    const row = buildToolRow(entry, theme, ownerCtx, pi, piExpanded, pad);
    trace.addChild(
      new MouseRegion(row, (event: any) => {
        if (!event || event.type !== "click" || event.button !== "left") return undefined;
        entry.rowOpen = !entry.rowOpen;
        if (!entry.rowOpen) clearEntryTimers(entry);
        const liveRun = traceEntries.get(entry.id)?.runId ?? entry.runId;
        bumpRun(liveRun);
        tracePokeOwner(liveRun);
        return { handled: true };
      }),
    );
    for (const item of afterMap.get(id) ?? []) addThinkingPreview(trace, runId, toolCallId, item, theme, pad);
  }
  // Footer collapses the run back to its header. The collapse resets any
  // row the user opened (see toggleRunOpen), so reopening restores the
  // one-line view. The up arrow mirrors the open header's down arrow.
  if (ids.length >= 1) {
    // Same clock as the header; long blocks keep the time visible at the
    // bottom even when the top header has scrolled out of the viewport.
    addFooter(trace, runId, toolCallId, time, theme, pad);
  }
}

/** Self-healing run view for one tool component. The run a tool belongs to
 *  can CHANGE after mount (a history re-plan at session_start, a rebuild),
 *  and the mounted component is a snapshot — so resolve the owner and the
 *  run on every render and repaint when either moved. Without this, rows
 *  mounted before the re-plan keep a stale grouping (two runs merged across
 *  a user message, thinking counts dropped) until something pokes them.
 *
 *  `hintId` is the tool this component was created for; its entry names the
 *  current run even after the provider re-assigns run ids. */
function buildTraceFor(
  toolCallId: string,
  runId: number,
  theme: Theme,
  ownerCtx: any,
  pi: ExtensionAPI,
): Component {
  const trace = new Container() as Container & { collapseOwner?: unknown };
  trace.collapseOwner = ownerCtx;
  let lastPaintAt = 0;
  // Last painted frame and the run revision it described. Non-owners do
  // only two Map lookups and an integer compare per frame: with one mounted
  // component per tool, scanning the whole run from every member made a
  // k-tool run cost O(k^2) per frame.
  let seenRun = -1;
  let seenOwner = false;
  let seenRev = -1;
  let seenOpen = false;
  let seenCols = -1;
  let seenPad = -1;
  let seenExpanded = false;
  let seenLiveRev = -1;
  let seenActive = false;
  let seenSecond = -1;
  let seenRowMask = "";
  let seenErrors = -1;
  let seenThinkMask = "";
  let seenThemeKey = "";
  const sync = (): boolean => {
    const current = traceEntries.get(toolCallId)?.runId ?? runId;
    const ids = traceRuns.get(current) ?? EMPTY_IDS;
    // Which component of the run paints it? The owner is the run's first
    // tool; every other mounted member renders nothing.
    const isOwner = ids[0] === toolCallId || (ids.length === 0 && traceOwnerId(current) === toolCallId);
    if (process.env.COLLAPSE_TRACE_DEBUG) console.error("SYNC", toolCallId, "run", current, "ids", JSON.stringify(ids), "owner", isOwner, "rev", runRevision(current));
    if (!isOwner) {
      // The fast path: an empty member's output cannot change with its run,
      // and it paints no text, so it must not sample the theme either.
      if (seenOwner && trace.children.length > 0) trace.clear();
      seenRun = current;
      seenOwner = false;
      return false;
    }
    const themeKey = themeFingerprint(theme);
    // renderCall updates this on every reuse (Pi hands a fresh context when
    // ctrl+o flips); paint with the latest one, not the creation closure.
    const ownerNow = (trace as { collapseOwner?: unknown }).collapseOwner ?? ownerCtx;
    const rev = runRevision(current);
    const summary = traceRunSummary(current);
    const openRun = isRunOpen(current);
    const cols = currentColumns() ?? -1;
    const pad = liveOutputPad(pi);
    const expanded = !!(ownerNow as { expanded?: unknown })?.expanded;
    // Only an open run shows the live preview text; a closed run's header
    // changes with the count alone (which bumps the run revision), so don't
    // include the per-delta token revision in its gate.
    const liveRev = openRun ? liveThinkingRevision(current) : 0;
    const thinkingItems = runThinkingItems(current);
    let thinkingMask = "";
    if (thinkingItems.length > 0) {
      thinkingMask = thinkingItems.map((item) => (item.open ? "1" : "0")).join("");
    }
    const active = summary.live || runThinkingLive(current);
    const second = active ? Math.floor(Date.now() / 1000) : 0;
    // Fast path: no input moved, no paint. Compare fields rather than
    // building a signature string every frame for every owner.
    const sameGate = (includeRev: boolean): boolean =>
      seenOwner && current === seenRun && (!includeRev || rev === seenRev) &&
      openRun === seenOpen && cols === seenCols && pad === seenPad &&
      expanded === seenExpanded && liveRev === seenLiveRev &&
      summary.rowMask === seenRowMask && summary.errorCount === seenErrors &&
      thinkingMask === seenThinkMask && active === seenActive && second === seenSecond &&
      themeKey === seenThemeKey;
    if (sameGate(true)) return false;
    // The run revision moved but no structural fact did: stream churn.
    // Terms are user actions and must paint immediately; only argument/
    // result churn is rate-limited to the breather cadence.
    const structuralSame = sameGate(false);
    if (structuralSame && active && lastPaintAt !== 0 &&
        Date.now() - lastPaintAt < PAINT_MIN_MS) return false;
    // paintTrace clears then rebuilds. If a stock renderer throws, restore
    // the previous children and leave the gate uncommitted so the next render
    // retries: fail-open means keep the last good frame, not freeze it.
    const previousChildren = trace.children;
    try {
      paintTrace(trace, current, toolCallId, theme, ownerNow, pi, pad);
    } catch (error) {
      trace.children = previousChildren;
      const stack = (error as { stack?: unknown })?.stack;
      if (process.env.ROWS_DEBUG) console.error("PAINT ERROR", toolCallId, "run", current, stack ?? error);
      throw error;
    }
    seenRun = current;
    seenOwner = true;
    seenRev = rev;
    seenOpen = openRun;
    seenCols = cols;
    seenPad = pad;
    seenExpanded = expanded;
    seenLiveRev = liveRev;
    seenActive = active;
    seenSecond = second;
    seenRowMask = summary.rowMask;
    seenErrors = summary.errorCount;
    seenThinkMask = thinkingMask;
    seenThemeKey = themeKey;
    lastPaintAt = Date.now();
    return true;
  };
  const paintRender = trace.render.bind(trace);
  trace.render = (width: number): readonly string[] => {
    try {
      sync();
    } catch {
      // A failed repaint must never blank the transcript: keep the last
      // good paint (fail-open, same rule as detach).
    }
    // Pi's self shell adds the separator blank line itself (see
    // ToolExecutionComponent.render); the render wrap strips it when this
    // block glues to the row above. Keep this component free of spacing.
    if (trace.children.length === 0) return EMPTY_LINES;
    return paintRender(width);
  };
  sync();
  return trace;
}

/** Stock status background for an expanded box: pending while streaming,
 *  error on failure, success once settled. Mirrors ToolExecutionComponent. */
function statusBgFn(theme: Theme, isPartial: unknown, isError: unknown): (text: string) => string {
  if (isPartial) return (text) => theme.bg("toolPendingBg", text);
  if (isError) return (text) => theme.bg("toolErrorBg", text);
  return (text) => theme.bg("toolSuccessBg", text);
}

/** One shared Box per tool instance holding [call, result], exactly like
 *  Pi's stock contentBox: a single continuous section with no seam. Both
 *  wrappers mutate it in place during the same update pass (Pi always runs
 *  call before result). Reused across passes; bg follows the latest phase. */
function stockBox(
  theme: Theme,
  state: CollapseSlots,
  isPartial: unknown,
  isError: unknown,
  paddingX: number,
): Box {
  let box = state.collapseBox;
  if (!box) {
    box = new Box(paddingX, 1, statusBgFn(theme, isPartial, isError));
    state.collapseBox = box;
  }
  box.setBgFn(statusBgFn(theme, isPartial, isError));
  box.setPaddingX(paddingX);
  return box;
}


/** Tool instances known to collapse, for visibility-toggle pokes. The toggle
 *  re-renders thinking blocks but explicitly skips tool components, so
 *  settled rows would stay stale without a poke through their invalidators.
 *  (No toggle event exists, hence the poll below.) Weak references: a Pi
 *  rebuild drops components, and the old strong Set kept every compacted
 *  row (and its whole tree) alive until the next session start. */
const POKE_REF = Symbol("collapsePokeRef");
const collapsePoke = new Set<WeakRef<object>>();

/** Register a tool instance for visibility-toggle pokes (see collapsePoke). */
function trackCollapse(state: CollapseSlots, context: any): void {
  if (state && typeof state === "object") {
    const tagged = state as unknown as { [POKE_REF]?: WeakRef<object> };
    if (!tagged[POKE_REF] || !collapsePoke.has(tagged[POKE_REF]!)) {
      const ref = new WeakRef(state);
      tagged[POKE_REF] = ref;
      collapsePoke.add(ref);
    }
  }
  if (typeof context?.invalidate === "function") state.collapseInvalidate = context.invalidate;
}

/** Backfill Pi's renderer timing from the entry (see the seeds in traceSync):
 *  a run observed in hidden mode never invoked the original renderers, so
 *  Pi's own state lacks the stamps a visible render expects — it would
 *  stamp both at switch time ("Took 0.0s"). Read-only when no entry
 *  exists (pure visible runs stay pure stock). Gaps always fill; defined
 *  values upgrade only from trustworthy sources (pi/history): a reload-
 *  time artifact in Pi state — visible replay window, or an early backfill
 *  of a fallback — must yield to exact/persisted stamps, or hidden and
 *  visible disagree about the same execution. Fallback and renderer-
 *  stamped entry values never clobber Pi state. */
function backfillRendererTiming(state: any, entry: TraceEntry | undefined): void {
  if (!state || typeof state !== "object" || !entry) return;
  if (state.startedAt === undefined) {
    if (entry.startedAt !== undefined) state.startedAt = entry.startedAt;
  } else if (entry.startedAt !== undefined && (entry.startedAtSrc === "pi" || entry.startedAtSrc === "history")) {
    state.startedAt = entry.startedAt;
  }
  if (state.endedAt === undefined) {
    if (entry.endedAt !== undefined) state.endedAt = entry.endedAt;
  } else if (entry.endedAt !== undefined && (entry.endedAtSrc === "pi" || entry.endedAtSrc === "history")) {
    state.endedAt = entry.endedAt;
  }
}

/** Invalidate after the current Pi render pass, never during it. Pi's
 *  ToolExecutionComponent.updateDisplay() invokes renderResult while it is
 *  still composing the self shell; a synchronous invalidate re-enters and
 *  duplicates cells. Microtasks run after updateDisplay returns and before
 *  the next paint. */
function scheduleInvalidate(context: any): void {
  const invalidate = context?.invalidate;
  if (typeof invalidate !== "function") return;
  const run = (): void => {
    try {
      invalidate();
    } catch {
      // A dead component must not break the next frame.
    }
  };
  try {
    if (typeof queueMicrotask === "function") queueMicrotask(run);
    else run();
  } catch {
    run();
  }
}

function scheduleRunPoke(runId: number): void {
  const run = (): void => {
    try {
      const current = traceEntries.get(traceRuns.get(runId)?.[0] ?? "")?.runId ?? runId;
      tracePokeOwner(current);
    } catch {
      // Cosmetic only.
    }
  };
  try {
    if (typeof queueMicrotask === "function") queueMicrotask(run);
    else run();
  } catch {
    run();
  }
}

/** Wrap a built-in definition with collapsed renderers; expanded + errors
 *  keep stock content, re-boxed in Pi's chrome for default-shell tools. */
export function collapseTool(
  original: any,
  makeLeft: (theme: Theme, args: any, isError: boolean, budget: number) => string,
  pi: ExtensionAPI,
): any {
  // edit already draws its own framing (stock self shell): boxing it again
  // would double the chrome.
  const needsBox = (original.renderShell ?? "default") !== "self";
  return {
    ...original,
    // Self framing: no Box means no background, border, indent, or padding
    // gaps — the row stands alone like the built-in edit tool's rows.
    renderShell: "self" as const,
    renderCall(args: any, theme: Theme, context: any): Component {
      trackCollapse((context?.state ?? {}) as CollapseSlots, context);
      if (!isHiddenThinking(pi)) {
        // Visible thinking: stock sections per tool (expanded and collapsed
        // alike — compact rows only exist in hidden mode).
        const state = (context?.state ?? {}) as CollapseSlots;
        backfillRendererTiming(state, typeof context?.toolCallId === "string" ? traceEntries.get(context.toolCallId) : undefined);
        const inner =
          original.renderCall(args, theme, { ...context, lastComponent: state.collapseCall }) ??
          new Text("", 0, 0);
        state.collapseCall = inner;
        if (!needsBox) return inner;
        const box = stockBox(
          theme, state, context?.isPartial, context?.isError,
          contextOutputPad(context, pi),
        );
        box.clear();
        box.addChild(inner);
        if (state.collapseResult) box.addChild(state.collapseResult);
        return box;
      }
      const toolCallId = context?.toolCallId;
      const entry = traceUpsert(original.name, toolCallId, original);
      if (!entry) {
        const live = !!context?.isPartial && !context?.isError;
        const right = countSuffix(theme, context?.state ?? {});
        const pad = liveOutputPad(pi);
        return new CollapsedLine(makeLeft(theme, args, !!context?.isError, rowBudget(pi, right, live, pad)), right, pad, theme, live);
      }
      const changed = traceSync(entry, args, context);
      backfillRendererTiming(context?.state, entry);
      if (typeof context?.invalidate === "function") entry.invalidate = context.invalidate;
      const currentRun = traceEntries.get(entry.id)?.runId ?? entry.runId;
      if (changed && traceOwnerId(currentRun) !== entry.id) scheduleRunPoke(currentRun);
      // Only the owner's invalidate should drive run repaints; a non-owner
      // overwriting the handle both lost the owner's path and could invoke
      // itself synchronously during its own updateDisplay.
      if (typeof context?.invalidate === "function" &&
          (traceOwnerId(currentRun) === entry.id || !traceOwnerPoke.has(currentRun))) {
        traceOwnerPoke.set(currentRun, context.invalidate);
      }
      // Every member of a run gets a self-healing view: the owner paints,
      // the others render nothing — and the roles can swap after a re-plan
      // without a remount. Reuse the view across Pi invalidates: the
      // signature gate inside skips paints whose inputs did not move.
      const state = (context?.state ?? {}) as CollapseSlots;
      const cached = state.collapseTrace;
      // Theme object identity is enough here: if the same Pi theme proxy
      // swaps palettes behind its stable identity, the trace's own sync
      // fingerprint repaints the owner on its next render. Non-owner members
      // never paint, so sampling the theme here was pure per-frame waste.
      if (cached && state.collapseTraceId === entry.id &&
          state.collapseTraceTheme === theme) {
        (cached as { collapseOwner?: unknown }).collapseOwner = context;
        return cached;
      }
      const trace = buildTraceFor(entry.id, entry.runId, theme, context, pi);
      state.collapseTrace = trace;
      state.collapseTraceId = entry.id;
      state.collapseTraceTheme = theme;
      return trace;
    },
    renderResult(result: any, options: any, theme: Theme, context: any): Component {
      trackCollapse((context?.state ?? {}) as CollapseSlots, context);
      if (!isHiddenThinking(pi)) {
        // Visible thinking: stock sections, exactly as Pi renders them.
        // Compact rows only exist in hidden mode, so there is no collapsed
        // branch here.
        const state = (context?.state ?? {}) as CollapseSlots;
        backfillRendererTiming(state, typeof context?.toolCallId === "string" ? traceEntries.get(context.toolCallId) : undefined);
        const inner =
          original.renderResult(result, options, theme, { ...context, lastComponent: state.collapseResult }) ??
          new Text("", 0, 0);
        state.collapseResult = inner;
        if (!needsBox) return inner;
        const box = stockBox(
          theme, state, options?.isPartial, context?.isError,
          contextOutputPad(context, pi),
        );
        box.clear();
        if (state.collapseCall) box.addChild(state.collapseCall);
        box.addChild(inner);
        return new Text("", 0, 0);
      }
      // Hidden thinking: trace mode. The owner's component draws every row;
      // this slot only syncs and stays empty.
      const toolCallId = context?.toolCallId;
      const entry = traceUpsert(original.name, toolCallId, original);
      const count = textCharCount(result?.content);
      const state = (context?.state ?? {}) as CollapseSlots;
      if (state.count !== count) state.count = count;
      const changed = entry ? traceSync(entry, context?.args, context, count, result) : false;
      if (entry) {
        backfillRendererTiming(context?.state, entry);
        if (typeof context?.invalidate === "function") entry.invalidate = context.invalidate;
      }
      if (changed && entry) {
        // A result renderer runs INSIDE ToolExecutionComponent.updateDisplay.
        // Calling invalidate() here re-enters updateDisplay before it has
        // finished adding the call cell, so the self shell ends up with
        // duplicate rows. Defer one microtask: the current update completes,
        // then the owner repaints with the new count.
        const currentRun = traceEntries.get(entry.id)?.runId ?? entry.runId;
        if (traceOwnerId(currentRun) === entry.id) scheduleInvalidate(context);
        else scheduleRunPoke(currentRun);
      }
      return new Text("", 0, 0);
    },
  };
}


/** Drop stale registrations (session start): components from the previous
 *  session must not be poked. */
export function clearCollapsePokes(): void {
  collapsePoke.clear();
}

/** Forget wrapped extension/MCP tool names (session teardown or tests). */
export function clearWrappedToolNames(): void {
  wrappedNames.clear();
}

/** Test-only reset: clear poke registrations, wrapped names and
 *  visibility-toggle baselines so a render test starts from a known world. */
export function resetRowsState(): void {
  collapsePoke.clear();
  wrappedNames.clear();
}

/** Invalidate every known tool: the visibility toggle changes the render mode
 *  but Pi only repaints assistant messages, so settled rows need a poke. */
export function pokeAllCollapse(): void {
  for (const ref of [...collapsePoke]) {
    const state = ref.deref();
    if (!state) {
      collapsePoke.delete(ref);
      continue;
    }
    try {
      (state as { collapseInvalidate?: () => void }).collapseInvalidate?.();
    } catch {
      // One dead component must not block the rest.
    }
  }
}

/** Names of extension/MCP tools that opted into collapsing. */
const wrappedNames = new Set<string>();

export function wrappedToolNames(): string[] {
  return [...wrappedNames];
}

/** Wrap a tool definition from any source (extension or MCP) so its calls
 *  collapse like the built-ins. Tools that ship no renderers of their own
 *  get synthesized ones: the generic summary as the call, the plain output
 *  text as the expanded result. */
export function collapseDefinition(original: any, pi: ExtensionAPI): any {
  if (!original || original.__collapseWrapped) return original;
  const name = String(original.name ?? "");
  wrappedNames.add(name);
  const withRenderers = {
    ...original,
    renderCall:
      original.renderCall ??
      ((args: any, theme: Theme, context: any) => fallbackCall(name, args, theme, !!context?.expanded)),
    renderResult:
      original.renderResult ??
      ((result: any, options: any, theme: Theme) => fallbackResult(result, theme, !!options?.expanded)),
  };
  const wrapped = collapseTool(
    withRenderers,
    (theme: Theme, args: any, isError: boolean, budget: number) =>
      makeLeftFor(name, theme, args, isError, budget).text,
    pi,
  );
  wrapped.__collapseWrapped = true;
  return wrapped;
}

/** Plain text of a tool result, for tools with no result renderer. */
function textOf(result: any): string {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n")
    .replace(/\r/g, "");
}

/** Pi's fallback call cell: the tool name and its arguments. Used only for
 *  tools that ship no renderers of their own, so their opened and visible
 *  cells stay stock. */
function fallbackCall(name: string, args: any, theme: Theme, expanded: boolean): Component {
  // Mirror Pi's own fallback title styling byte-for-byte (stock uses bold).
  const head = theme.fg("toolTitle", theme.bold(name));
  const body = fallbackArgsText(args, expanded);
  if (!body) return new Text(head, 0, 0);
  return new Text(
    expanded ? `${head}\n${theme.fg("muted", body)}` : `${head} ${theme.fg("muted", body)}`,
    0,
    0,
  );
}

/** Pi's fallback result cell: the output text, previewed to ten lines until
 *  the cell is expanded. */
function fallbackResult(result: any, theme: Theme, expanded: boolean): Component {
  const text = textOf(result);
  if (!text) return new Text("", 0, 0);
  const { lines, remaining } = previewLines(text, expanded);
  let body = lines.map((line) => theme.fg("toolOutput", line)).join("\n");
  if (remaining > 0) {
    body += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
  }
  return new Text(body, 0, 0);
}
