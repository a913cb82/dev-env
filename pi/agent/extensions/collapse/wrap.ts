/** Per-instance render wrap for collapsed run owners, plus the
 *  thinking-side counterpart (leading-spacer surgery).
 *
 * Pi's `ToolExecutionComponent` prepends one blank line to every non-empty
 * self-shell render (`lines.push("")` before content lines), and the custom
 * renderer cannot suppress it. That line is a SHARED separator: it is the
 * gap after a thinking label (which must go) and the paragraph seam after
 * prose (which must stay). So the shadow strips conditionally, per render:
 *
 *   render: drop a single leading "" only when the previous sibling renders
 *     a thinking run, collapsed or expanded, (or is another tool row)
 *     directly above — i.e. nothing but thinking pixels sit between the
 *     tool block and the row above. After prose, or as a first child, the
 *     blank is kept byte-identical.
 *   handleMouse: re-base y by +1 under the same verdict (Pi rejects y<=0
 *     and delegates y-1, so displayed rows shift up by exactly the stripped
 *     line — and a click on a KEPT blank still hits nothing).
 *
 * Mirror image below the block: an assistant row whose first rendered line
 * is a thinking run, collapsed or expanded, directly follows a tool row,
 * its leading `Spacer(1)` is removed (public `removeChild` on its
 * `contentContainer`). Prose-first rows, non-tool predecessors, and global
 * visible-thinking mode are never touched. Both directions are pure
 * structure (class names + child order), so a per-row expand/collapse
 * self-heals through the class check with no unwrap pass.
 *
 * Never a prototype touch, never Pi sources: instance shadows and a
 * child removal Pi itself re-adds on its next rebuild. Fail-open
 * throughout: anything unrecognized keeps stock rendering.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { healPartialDetachedRow, isStandaloneBlockRow, isThinkingRow, reconcileStreamingLabel, refreshThinkingRows, walkerTui } from "./labels.js";
import { classNameOf, isSpacerLike } from "./tree.js";
import { isHiddenThinking } from "./settings.js";
import { traceEntries, traceOwnerId } from "./trace.js";

export interface WrapCounts {
  wrapped: number;
  skipped: number;
  already: number;
  spacers: number;
  synced: number;
}

/** Marks instances carrying our shadows (same module instance, so one
 *  symbol cannot collide with a foreign one). */
const WRAPPED = Symbol("collapseRenderWrap");

/** Installed shadows plus the originals they replaced, to prove on unwrap
 *  that the current methods are still ours before restoring (never touch a
 *  method we did not install). Originals are stored unbound and restored
 *  by assignment, so unwrap works whether the original lived on the
 *  prototype (real Pi components) or the instance (test doubles). */
interface InstalledWrap {
  shadowRender: unknown;
  shadowHandleMouse: unknown;
  origRender: (width: number) => string[];
  origHandleMouse: (event: unknown) => unknown;
}
const installedWraps = new WeakMap<object, InstalledWrap>();

let wrapOutcome = "idle (no pass yet)";

/** Marks assistant rows carrying our `updateContent` shadow (distinct from
 *  the render/handleMouse shadows on tool components; the two node kinds
 *  never overlap). */
const ROW_SYNCED = Symbol("collapseRowSync");

/** Installed row-sync shadows plus the original they replaced. */
interface InstalledRowSync {
  shadowUpdateContent: unknown;
  origUpdateContent: (message: unknown, streaming?: boolean) => unknown;
}
const installedRowSyncs = new WeakMap<object, InstalledRowSync>();

/** A pass scheduled but not yet run (at most one pending: repeat captures
 *  during a render storm collapse into a single immediate pass). */
let scheduledPass: { pi: ExtensionAPI } | undefined;
let scheduledHandle: unknown;
let wrapGeneration = 0;

/** Cumulative work since activation. Per-pass counts alone read as "the
 *  wrap is broken" once everything is already healed and a pass reports
 *  zeros, so the diagnostic shows both. */
const wrapTotals = { wrapped: 0, spacers: 0, synced: 0 };

/** Test-only reset: clear wrap totals, outcome and pending pass so a
 *  render test starts from a known world. Production never calls it.
 *  Installed shadows live on their components (WeakMaps) and die with
 *  them; totals are the shared state that must reset. */
export function resetWrapState(): void {
  cancelScheduledWrappingPass();
  wrapTotals.wrapped = 0;
  wrapTotals.spacers = 0;
  wrapTotals.synced = 0;
  wrapOutcome = "idle (no pass yet)";
}

/** Cancel a pending post-capture pass (shutdown / session switch). The
 *  callback also checks a generation token, so an immediate that already
 *  queued cannot call into a dead activation's pi. */
export function cancelScheduledWrappingPass(owner?: ExtensionAPI): void {
  // A newer activation may have replaced the pending pass. Shutting down an
  // older activation must leave the newer pass alone (caller passes its pi).
  if (owner !== undefined && scheduledPass !== undefined && scheduledPass.pi !== owner) return;
  wrapGeneration++;
  try {
    if (scheduledHandle !== undefined && typeof clearImmediate === "function") {
      clearImmediate(scheduledHandle as any);
    }
  } catch {
    // No immediate host: the token check still drops the stale callback.
  }
  scheduledHandle = undefined;
  scheduledPass = undefined;
}

/** Sync an assistant row's `updateContent`: after Pi rebuilds the children
 *  (streaming delta, click-toggle), re-drop the leading spacer when the
 *  live gate still holds. The gate re-evaluates per call, so a toggle to
 *  visible thinking (Markdown children) simply stops healing. Returns true
 *  when this call installed the shadow. */
export function syncRowUpdates(
  row: unknown,
  pi: ExtensionAPI,
  getPrev?: () => unknown,
): boolean {
  try {
    if (!isThinkingRow(row)) return false;
    if ((row as Record<symbol, unknown>)[ROW_SYNCED] === true) return false;
    const unbound = row.updateContent;
    const orig = unbound.bind(row);
    const prevOf = getPrev ?? (() => undefined);
    row.updateContent = (message: unknown, streaming?: boolean): unknown => {
      const result = orig(message, streaming);
      try {
        if (isHiddenThinking(pi)) {
          // A partially detached mixed row must not resurrect Pi's hidden
          // thinking label after its content rebuild.
          healPartialDetachedRow(row);
          if (!isStandaloneBlockRow(row, pi)) {
            dropLeadingSpacers(row, prevOf());
            squeezeLeadingSpacers(row);
          }
        }
      } catch {
        // Pi's rebuild stands; the next pass heals.
      }
      return result;
    };
    installedRowSyncs.set(row, {
      shadowUpdateContent: row.updateContent,
      origUpdateContent: unbound,
    });
    (row as Record<symbol, unknown>)[ROW_SYNCED] = true;
    return true;
  } catch {
    return false;
  }
}

/** Remove the row-sync shadow iff it is still ours. */
function unsyncRowUpdates(row: unknown): boolean {
  try {
    if (!row || typeof row !== "object") return false;
    if ((row as Record<symbol, unknown>)[ROW_SYNCED] !== true) return false;
    const installed = installedRowSyncs.get(row);
    if (!installed) return false;
    if (installed.shadowUpdateContent === (row as { updateContent?: unknown }).updateContent) {
      try {
        (row as { updateContent: unknown }).updateContent = installed.origUpdateContent;
      } catch {
        return false;
      }
    }
    installedRowSyncs.delete(row);
    try {
      delete (row as Record<symbol, unknown>)[ROW_SYNCED];
    } catch {
      // Mark unreadable: treat as unsynced; the method is restored.
    }
    return true;
  } catch {
    return false;
  }
}

/** Schedule one pass on the next immediate tick (coalesced). The walker
 *  handle becomes valid inside a render, where tree surgery is unsafe;
 *  the tick runs right after that render commits, so post-reload rows
 *  converge in milliseconds instead of waiting out the 1s poll. */
export function scheduleWrappingPass(pi: ExtensionAPI): void {
  try {
    if (scheduledPass) {
      scheduledPass.pi = pi;
      return;
    }
    if (typeof setImmediate !== "function") {
      wrappingPass(pi);
      return;
    }
    const token = wrapGeneration;
    scheduledPass = { pi };
    scheduledHandle = setImmediate(() => {
      scheduledHandle = undefined;
      if (token !== wrapGeneration) {
        scheduledPass = undefined;
        return;
      }
      const pending = scheduledPass;
      scheduledPass = undefined;
      if (!pending) return;
      try {
        // Runs after the event chain that scheduled it, so the rows already
        // hold the delta Pi just applied: refresh the row cache, relabel live
        // rows here as well as inline (makes event ordering irrelevant; the
        // second attempt is a no-op when the first one already wrote).
        refreshThinkingRows();
        reconcileStreamingLabel(pending.pi);
        wrappingPass(pending.pi);
      } catch {
        // The poll tick stays the backstop.
      }
    });
  } catch {
    // The poll tick stays the backstop.
  }
}

export function wrapStatus(): string {
  return wrapOutcome;
}

/** A thinking run's region: a MouseRegion wrapping hidden (`Text`) or
 *  expanded (`Markdown`) thinking. Pi only ever wraps thinking runs this
 *  way (prose and errors render bare), and hidden-vs-visible is exactly
 *  Text-vs-Markdown — so the class encodes the run without any settings
 *  lookup, including per-run click-toggles. Global visible mode never
 *  reaches this check: the passes early-return while it is on. */
function isThinkingRegion(node: unknown): boolean {
  try {
    if (classNameOf(node) !== "MouseRegion") return false;
    const childName = classNameOf((node as { child?: unknown }).child);
    return childName === "Text" || childName === "Markdown";
  } catch {
    return false;
  }
}

/** The rendered children of an assistant row: Pi nests them one level down
 *  in the public `contentContainer` (images may attach beside it, which the
 *  fallback covers by scanning the row's own children). */
function rowKids(row: unknown): unknown[] {
  try {
    const container = (row as { contentContainer?: { children?: unknown } }).contentContainer;
    if (container && Array.isArray(container.children)) return container.children as unknown[];
    const direct = (row as { children?: unknown }).children;
    if (Array.isArray(direct)) return direct as unknown[];
  } catch {
    // Fall through to empty: no scannable children, no surgery.
  }
  return [];
}

/** True when the tool block and the row above share one visual block: the
 *  previous sibling renders a hidden thinking label (or is another tool
 *  row) with nothing else between. Prose, errors, first-child position,
 *  or anything unrecognized keeps the separator. Evaluated per render:
 *  a sibling streaming from thinking into prose flips the verdict live. */
function gluesToPrev(prev: unknown): boolean {
  try {
    if (!prev || typeof prev !== "object") return false;
    // Tool-to-tool run boundaries stay glued (r31 behavior).
    if (isToolComponent(prev)) return true;
    if (!isThinkingRow(prev)) return false;
    // Judge the rendered children, not the whole message: a [text, thinking]
    // row ends in its label and must glue, while [thinking, text] ends in
    // Markdown and keeps its blank. The verdict self-heals on every render,
    // so a streaming row that later grows prose restores the blank.
    const kids = rowKids(prev);
    for (let i = kids.length - 1; i >= 0; i--) {
      if (isSpacerLike(kids[i])) continue;
      return isThinkingRegion(kids[i]);
    }
    return false;
  } catch {
    return false;
  }
}

/** A row rebuilt by Pi can end up with more than one leading spacer (the
 *  resume path mounts rows before the extension repairs them, and Pi's
 *  updateContent appends rather than replaces). One blank belongs there;
 *  the duplicates make the same transcript render one line taller than it
 *  does live. Idempotent: keeps exactly one. */
function squeezeLeadingSpacers(row: unknown): number {
  try {
    if (!isThinkingRow(row)) return 0;
    const container = (row as { contentContainer?: { children?: unknown[]; removeChild?: (c: unknown) => unknown } }).contentContainer;
    if (!container || !Array.isArray(container.children) || typeof container.removeChild !== "function") return 0;
    let leading = 0;
    for (const child of container.children) {
      if (!isSpacerLike(child)) break;
      leading++;
    }
    let dropped = 0;
    while (leading > 1) {
      try {
        container.removeChild(container.children[0]);
        leading--;
        dropped++;
      } catch {
        break;
      }
    }
    return dropped;
  } catch {
    return 0;
  }
}

/** Drop the leading spacers of a thinking row that opens directly under a
 *  tool row: after removal the row's first rendered line is its hidden
 *  label, glued to the tools above. Only spacers BEFORE the first
 *  non-spacer child go (a prose-first row keeps everything); the label
 *  itself is never touched. Returns spacers removed. Pi re-adds the
 *  spacer on its next content rebuild (streaming delta, visibility
 *  toggle), so the next pass simply re-applies — self-healing. */
function dropLeadingSpacers(row: unknown, prev: unknown): number {
  try {
    if (!isThinkingRow(row)) return 0;
    if (!prev || typeof prev !== "object" || !isToolComponent(prev)) return 0;
    const container = (row as { contentContainer?: { children?: unknown[]; removeChild?: (c: unknown) => unknown } }).contentContainer;
    if (!container || !Array.isArray(container.children) || typeof container.removeChild !== "function") return 0;
    let first = -1;
    for (let i = 0; i < container.children.length; i++) {
      if (isSpacerLike(container.children[i])) continue;
      first = i;
      break;
    }
    if (first < 0 || !isThinkingRegion(container.children[first])) return 0;
    const leading = container.children.slice(0, first);
    let dropped = 0;
    for (const child of leading) {
      try {
        container.removeChild(child);
        dropped++;
      } catch {
        // One stuck spacer keeps its blank; the rest still go.
      }
    }
    return dropped;
  } catch {
    return 0;
  }
}

/** A Pi tool execution component, duck-typed (never `instanceof`: jiti
 *  breaks it, same reason `isThinkingRow` duck-types). Real rows expose all
 *  four; stock Pi internals (`Spacer`, `Text`, `Container`) expose none of
 *  the tool trio, so they can never match. */
function isToolComponent(node: unknown): node is {
  toolCallId: string;
  getRenderShell(): string;
  render(width: number): string[];
  handleMouse(event: unknown): unknown;
} {
  if (!node || typeof node !== "object") return false;
  const candidate = node as Record<string, unknown>;
  return (
    typeof candidate.toolCallId === "string" &&
    typeof candidate.getRenderShell === "function" &&
    typeof candidate.render === "function" &&
    typeof candidate.handleMouse === "function"
  );
}

/** Wrap this instance iff it is OUR collapsed run owner: hidden thinking
 *  (visible mode keeps stock spacing), a self-shell component (our tools
 *  render through the self shell; foreign/default shells keep their
 *  `Spacer`+`Box` chrome), and the first tool of its trace run (non-owners
 *  render `[]`, nothing to strip). */
export function isWrappable(node: unknown, pi: ExtensionAPI): boolean {
  try {
    if (!isHiddenThinking(pi)) return false;
    if (!isToolComponent(node)) return false;
    let shell: string;
    try {
      shell = node.getRenderShell();
    } catch {
      return false;
    }
    if (shell !== "self") return false;
    const entry = traceEntries.get(node.toolCallId);
    if (!entry) return false;
    return traceOwnerId(entry.runId) === node.toolCallId;
  } catch {
    return false;
  }
}

/** Install the shadows. `getPrev` reads the live previous sibling on
 *  every render, so streaming siblings flip the verdict without a re-wrap.
 *  Returns true when this call wrapped. */
export function wrapToolComponent(
  node: unknown,
  pi: ExtensionAPI,
  getPrev?: () => unknown,
): boolean {
  try {
    if (!isToolComponent(node)) return false;
    if ((node as Record<symbol, unknown>)[WRAPPED] === true) return false;
    const unboundRender = node.render;
    const unboundHandleMouse = node.handleMouse;
    const origRender = node.render.bind(node);
    const origHandleMouse = node.handleMouse.bind(node);
    const prevOf = getPrev ?? (() => undefined);
    // What the last render actually did. Clicks must follow the lines the
    // user is looking at: recomputing `gluesToPrev` here disagreed with the
    // render after a thinking-visibility toggle (visible renders keep the
    // blank, clicks still re-based +1) and after a partial/empty render.
    let strippedLastRender = false;
    let hasRendered = false;
    node.render = (width: number): string[] => {
      // Visible mode restores stock sections: bypass live, so a toggle
      // needs no unwrap pass and already-wrapped instances follow it.
      let hidden = true;
      try {
        hidden = isHiddenThinking(pi);
      } catch {
        hidden = true;
      }
      const lines = origRender(width);
      hasRendered = true;
      strippedLastRender = false;
      if (!hidden) return lines;
      let strip = false;
      try {
        strip = gluesToPrev(prevOf());
      } catch {
        strip = false;
      }
      if (strip && Array.isArray(lines) && lines.length > 0 && lines[0] === "") {
        strippedLastRender = true;
        return lines.slice(1);
      }
      return lines;
    };
    node.handleMouse = (event: unknown): unknown => {
      if (!event || typeof event !== "object") return origHandleMouse(event);
      const y = (event as { y?: unknown }).y;
      if (typeof y !== "number") return origHandleMouse(event);
      // A kept blank must keep stock hit behavior: only re-base when the
      // render above stripped the same line.
      if (hasRendered) {
        if (!strippedLastRender) return origHandleMouse(event);
      } else {
        // No render has happened yet (a test or a synthetic click): fall
        // back to the live predicate. Once anything rendered, the cached
        // verdict governs, so a toggle can never leave clicks off by one.
        let strip = false;
        try {
          strip = isHiddenThinking(pi) && gluesToPrev(prevOf());
        } catch {
          strip = false;
        }
        if (!strip) return origHandleMouse(event);
      }
      return origHandleMouse({ ...(event as Record<string, unknown>), y: y + 1 });
    };
    installedWraps.set(node, {
      shadowRender: node.render,
      shadowHandleMouse: node.handleMouse,
      origRender: unboundRender,
      origHandleMouse: unboundHandleMouse,
    });
    (node as Record<symbol, unknown>)[WRAPPED] = true;
    return true;
  } catch {
    return false;
  }
}

/** Remove the shadows iff they are still ours. Returns true when unwrapped. */
export function unwrapToolComponent(node: unknown): boolean {
  try {
    if (!node || typeof node !== "object") return false;
    if ((node as Record<symbol, unknown>)[WRAPPED] !== true) return false;
    const installed = installedWraps.get(node);
    if (!installed) return false;
    const hasRender = installed.shadowRender === (node as { render?: unknown }).render;
    const hasHandle = installed.shadowHandleMouse === (node as { handleMouse?: unknown }).handleMouse;
    let restoredRender = false;
    if (hasRender) {
      try {
        (node as { render: unknown }).render = installed.origRender;
        restoredRender = true;
      } catch {
        return false;
      }
    }
    if (hasHandle) {
      try {
        (node as { handleMouse: unknown }).handleMouse = installed.origHandleMouse;
      } catch {
        // Keep both shadows and the marker if the pair cannot be restored:
        // a render-only restore would leave a click shadow that re-bases y
        // on a stock layout (off-by-one hits).
        if (restoredRender) {
          try {
            (node as { render: unknown }).render = installed.shadowRender;
          } catch {
            // Best effort; the marker still records the stale click shadow.
          }
        }
        return false;
      }
    }
    installedWraps.delete(node);
    try {
      delete (node as Record<symbol, unknown>)[WRAPPED];
    } catch {
      // Mark unreadable: treat as unwrapped; the methods are restored.
    }
    return true;
  } catch {
    return false;
  }
}

/** Restore every wrapped instance (teardown path; production rebuilds
 *  normally strand old instances, which die with their components). */
export function unwrapAll(): number {
  // Instances are only reachable via the tree; sweep it.
  let count = 0;
  try {
    const tui = walkerTui();
    const children = (tui as { children?: unknown } | undefined)?.children;
    if (!Array.isArray(children)) return 0;
    const stack: unknown[] = [...children];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (
        (node as Record<symbol, unknown>)[WRAPPED] === true ||
        (node as Record<symbol, unknown>)[ROW_SYNCED] === true
      ) {
        if (unwrapToolComponent(node)) count++;
        if (unsyncRowUpdates(node)) count++;
        continue;
      }
      const kids = (node as { children?: unknown }).children;
      if (Array.isArray(kids)) stack.push(...kids);
    }
  } catch {
    // Cosmetic only.
  }
  return count;
}

/** Walk the captured TUI tree: wrap wrappable run owners and drop the
 *  leading spacer of thinking rows that open directly under tools.
 *  Idempotent: wrapped instances are counted, never re-wrapped; missing
 *  spacers are simply not counted. Frames carry (parent, index) so both
 *  halves can read the live previous sibling. */
export function wrappingPass(pi: ExtensionAPI): WrapCounts {
  const counts: WrapCounts = { wrapped: 0, skipped: 0, already: 0, spacers: 0, synced: 0 };
  try {
    const tui = walkerTui();
    const children = (tui as { children?: unknown } | undefined)?.children;
    if (!Array.isArray(children)) {
      wrapOutcome = "inactive (no TUI handle)";
      return counts;
    }
    if (!isHiddenThinking(pi)) {
      wrapOutcome = "idle (thinking visible)";
      return counts;
    }
    const root = {
      get children(): unknown[] {
        try {
          const live = (tui as { children?: unknown }).children;
          return Array.isArray(live) ? live : children;
        } catch {
          return children;
        }
      },
    };
    const stack: { node: unknown; parent: { children: unknown[] } }[] = children.map(
      (node) => ({ node, parent: root }),
    );
    while (stack.length > 0) {
      const frame = stack.pop();
      if (!frame) continue;
      const { node, parent } = frame;
      if (!node || typeof node !== "object") continue;
      if ((node as Record<symbol, unknown>)[WRAPPED] === true) {
        const installed = installedWraps.get(node as object);
        const renderIntact = !!installed && (node as { render?: unknown }).render === installed.shadowRender;
        const handleIntact = !!installed && (node as { handleMouse?: unknown }).handleMouse === installed.shadowHandleMouse;
        if (renderIntact && handleIntact) {
          counts.already++;
          continue;
        }
        // A host replaced one shadow: restore our side to its original and
        // wrap the host's new method cleanly instead of trusting the mark.
        try {
          if (installed) {
            if (renderIntact) (node as { render: unknown }).render = installed.origRender;
            if (handleIntact) (node as { handleMouse: unknown }).handleMouse = installed.origHandleMouse;
          }
          delete (node as Record<symbol, unknown>)[WRAPPED];
          installedWraps.delete(node as object);
        } catch {
          counts.skipped++;
          continue;
        }
      }
      if (isWrappable(node, pi)) {
        // Resolve the previous sibling at render time: siblings above can be
        // removed (detached thinking rows), and a captured index then points
        // at the wrong node — the block would strip Pi's separator after
        // prose instead of keeping it. Capture the PARENT, not its array:
        // Container.clear() reassigns `children`, and a captured array
        // would orphan the closure (the row then never strips again).
        const getPrev = (): unknown => {
          const live = (parent as { children?: unknown[] }).children;
          if (!Array.isArray(live)) return undefined;
          const at = live.indexOf(node);
          return at > 0 ? live[at - 1] : undefined;
        };
        if (wrapToolComponent(node, pi, getPrev)) counts.wrapped++;
        else counts.skipped++;
        // A wrapped tool's subtree is the stock cell: it cannot contain
        // another row or tool, so stop here (the walk is the hot path).
        continue;
      }
      if (isThinkingRow(node)) {
        const getPrev = (): unknown => {
          const live = (parent as { children?: unknown[] }).children;
          if (!Array.isArray(live)) return undefined;
          const at = live.indexOf(node);
          return at > 0 ? live[at - 1] : undefined;
        };
        try {
          if (!isStandaloneBlockRow(node, pi)) {
            counts.spacers += dropLeadingSpacers(node, getPrev());
            counts.spacers += squeezeLeadingSpacers(node);
          }
        } catch {
          // Surgery skipped; the blank stays stock.
        }
        try {
          if (syncRowUpdates(node, pi, getPrev)) counts.synced++;
        } catch {
          // The next pass retries the install.
        }
        // Assistant rows contain markdown/text only, never another tool or
        // thinking row: descending costs the whole message body for nothing.
        continue;
      }
      counts.skipped++;
      const kids = (node as { children?: unknown }).children;
      if (Array.isArray(kids)) {
        const holder = {
          get children(): unknown[] {
            try {
              const live = (node as { children?: unknown }).children;
              return Array.isArray(live) ? live : kids;
            } catch {
              return kids;
            }
          },
        };
        for (let i = kids.length - 1; i >= 0; i--) {
          stack.push({ node: kids[i], parent: holder });
        }
      }
    }
    // Tallies are cumulative across passes: an idle pass reports zeros here
    // but the totals still show the work that holds the layout together.
    wrapTotals.wrapped += counts.wrapped;
    wrapTotals.spacers += counts.spacers;
    wrapTotals.synced += counts.synced;
    wrapOutcome = `active (total ${wrapTotals.wrapped} wrapped, ${wrapTotals.spacers} spacer(s), ${wrapTotals.synced} synced; last pass ${counts.wrapped} new, ${counts.already} already)`;
  } catch {
    wrapOutcome = "inactive (walk failed)";
  }
  return counts;
}
