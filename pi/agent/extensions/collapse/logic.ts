// Pure formatting helpers for the collapse extension (collapsed tool and
// thinking rows). Only the width primitives come from pi-tui: terminal width
// is grapheme/cell based, and every label budget must agree with the cell
// count Pi actually renders.
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

/** One-cell left rule that groups a run of collapsed rows. It lives in
 *  column 1 and replaces the leading pad cell, so content still starts on
 *  column 2 — see the rows.ts render. */
export const ROW_RAIL = "\u258f";

/** Working-spinner braille frames in Pi Loader order, shared by tool rows
 *  (rows.ts) and the streaming thinking row (labels.ts). Lives here, on
 *  the import-free leaf, so both consumers read one grid. */
export const WHEEL_FRAMES = ["\u280b", "\u2819", "\u2839", "\u2838", "\u283c", "\u2834", "\u2826", "\u2827", "\u2807", "\u280f"] as const;
/** Working-spinner quantum: Pi Loader's own 80ms cadence. One constant
 *  for the frame math and the repaint timer, so they cannot drift. */
export const WHEEL_MS = 80;

/** Frame index on the absolute wall-clock grid, no epoch or tracking. */
export function wheelFrameAt(nowMs: number = Date.now()): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) return 0;
  return Math.floor(nowMs / WHEEL_MS) % WHEEL_FRAMES.length;
}

/** Per-tool execution windows recovered from persisted history. Starts
 *  prefer the assistant ENTRY timestamp: entries are appended at finalize,
 *  right as execution begins (sleep-20 calls span exactly 20.0s from it),
 *  while the message timestamp marks turn start — thinking lead included
 *  (median ~4s, p90 ~15s). Ends use the toolResult message timestamp
 *  (recorded at completion; entry time matches within 0.01s). Verified
 *  against 1000+ persisted pairs: zero negative spans, zero missing
 *  stamps; the message stamp remains the fallback, mirroring Pi's own
 *  getMessageActivityTime. Same-turn sequential calls share the entry
 *  stamp, so later calls read generous — still closer than stock history
 *  (0.0s). */
export function toolTimings(
  entries: Array<{ type?: unknown; timestamp?: unknown; message?: unknown }> | undefined | null,
): Map<string, { startedAt?: number; endedAt?: number }> {
  const out = new Map<string, { startedAt?: number; endedAt?: number }>();
  if (!Array.isArray(entries)) return out;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const entryTime = (e: { timestamp?: unknown }): number | undefined => {
    if (typeof e.timestamp === "number") return Number.isFinite(e.timestamp) ? e.timestamp : undefined;
    if (typeof e.timestamp !== "string" || e.timestamp.trim() === "") return undefined;
    const t = new Date(e.timestamp).getTime();
    return Number.isFinite(t) ? t : undefined;
  };
  const slot = (id: string) => {
    let s = out.get(id);
    if (!s) {
      s = {};
      out.set(id, s);
    }
    return s;
  };
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const message = (entry as { message?: unknown }).message;
    if (!message || typeof message !== "object") continue;
    const msg = message as { role?: unknown; content?: unknown; timestamp?: unknown; toolCallId?: unknown };
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const start = entryTime(entry) ?? num(msg.timestamp);
      if (start === undefined) continue;
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        const call = block as { type?: unknown; id?: unknown };
        if (call.type !== "toolCall" || typeof call.id !== "string" || !call.id) continue;
        const s = slot(call.id);
        if (s.startedAt === undefined) s.startedAt = start;
      }
    } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
      const end = num(msg.timestamp) ?? entryTime(entry);
      if (end === undefined) continue;
      const s = slot(msg.toolCallId);
      if (s.endedAt === undefined) s.endedAt = end;
    }
  }
  return out;
}

/** Every toolCall id in the current branch, own or foreign. Used to drop
 *  registrations from a previous session without depending on timestamps:
 *  a history rebuild often has none, and pruning by timing keys would delete
 *  rows that are still on screen. */
export function branchToolIds(
  entries: Array<{ type?: unknown; message?: unknown }> | undefined | null,
): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(entries)) return ids;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || entry.type !== "message") continue;
    const message = entry.message as { role?: unknown; content?: unknown } | undefined;
    if (!message || typeof message !== "object" || message.role !== "assistant") continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const call = block as { type?: unknown; id?: unknown };
      if (call.type === "toolCall" && typeof call.id === "string" && call.id) ids.add(call.id);
    }
  }
  return ids;
}

/** Entries in the order Pi actually renders them. A compaction is a
 *  checkpoint: Pi draws its summary first, then the kept entries and the
 *  entries after it. The raw branch keeps the summary in its historical
 *  position, where it looks like a separator and splits one run in two. */
export function sessionContextEntries(source: unknown): any[] {
  if (!source || typeof source !== "object") return [];
  const sm = source as {
    buildContextEntries?: () => unknown;
    getBranch?: () => unknown;
    getEntries?: () => unknown;
  };
  // Try each in turn: an old mock may lack the context method, and a Pi
  // upgrade that makes it throw must not take the collapse view down with
  // it. An empty array is still a real answer and stops the fallback.
  for (const key of ["buildContextEntries", "getBranch", "getEntries"] as const) {
    let read: unknown;
    try {
      read = (sm as Record<string, unknown>)[key];
    } catch {
      // A hostile accessor getter must fail open like a throwing call.
      continue;
    }
    if (typeof read !== "function") continue;
    try {
      const list = (read as () => unknown).call(sm);
      if (Array.isArray(list)) return list;
    } catch {
      // Try the next accessor.
    }
  }
  return [];
}

export function formatCharCount(chars: number): string {
  const n = Number.isFinite(chars) ? Math.max(0, Math.floor(chars)) : 0;
  // Compact units stay within a readable width at any magnitude; one decimal
  // rounds 999 up to 1.0k and 999950 up to 1.0M instead of 1000.0k.
  if (n >= 999_950_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1000).toFixed(1)}k`;
}

export function splitDirBase(filePath: string): { dir: string; base: string } {
  const index = filePath.lastIndexOf("/");
  if (index === -1) return { dir: "", base: filePath };
  return { dir: filePath.slice(0, index + 1), base: filePath.slice(index + 1) };
}

export function formatLineRange(offset?: number | null, limit?: number | null): string {
  const normalize = (value: unknown): number | undefined => {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(n)) return undefined;
    return Math.max(1, Math.floor(n));
  };
  const off = normalize(offset);
  const lim = normalize(limit);
  if (off === undefined && lim === undefined) return "";
  const start = off ?? 1;
  if (lim === undefined) return `:${start}`;
  return `:${start}-${start + lim - 1}`;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncateMiddle(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (visibleWidth(text) <= limit) return text;
  if (limit < 2) return sliceByColumn(text, 0, limit, true);
  const keep = limit - 1;
  const start = Math.ceil(keep / 2);
  const end = keep - start;
  const head = sliceByColumn(text, 0, start, true);
  const tail = end > 0 ? sliceByColumn(text, Math.max(0, visibleWidth(text) - end), end, true) : "";
  return `${head}…${tail}`;
}

/** UTF-16-safe head/tail slices: never cut between a surrogate pair. */
function safeHead(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit <= 0) return "";
  const cut = text.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Drop a surrogate half left at a slice boundary, so a windowed preview can
 *  never emit a lone surrogate (renders as a replacement glyph). */
function dropSplitSurrogate(text: string, side: "head" | "tail"): string {
  if (side === "tail") return /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text;
  return /^[\uDC00-\uDFFF]/.test(text) ? text.slice(1) : text;
}

/** A collapsed one-line preview: middle-truncated, so it keeps the head AND
 *  the tail. Collapsing the whole text first would make the label cost
 *  O(thinking) — a megabyte block took ~8ms, and the label is rebuilt on
 *  every streaming delta and every resize frame. The preview shows at most
 *  one line, so only the head and tail windows are collapsed; the window
 *  doubles when a whitespace-heavy head or tail cannot fill its half, which
 *  keeps the result byte-identical to the exact path and never costs more
 *  than the old behaviour. */
export function thinkingPreview(text: string, maxChars = 64): string {
  const cells = Math.max(1, Number.isFinite(maxChars) ? Math.floor(maxChars) : 64);
  if (cells === 1) {
    // Tiny budget: find the first non-whitespace glyph in bounded windows
    // instead of collapsing the entire input.
    let window = 256;
    for (;;) {
      if (text.length <= window) return truncateMiddle(collapseWhitespace(text), 1);
      const head = collapseWhitespace(dropSplitSurrogate(text.slice(0, window), "tail"));
      if (head) return sliceByColumn(head, 0, 1, true);
      window *= 2;
    }
  }
  const start = Math.ceil((cells - 1) / 2);
  const end = Math.max(0, cells - 1 - start);
  let window = Math.max(256, cells * 4);
  for (;;) {
    if (text.length <= window * 2) return truncateMiddle(collapseWhitespace(text), cells);
    const head = collapseWhitespace(dropSplitSurrogate(text.slice(0, window), "tail"));
    const tail = collapseWhitespace(dropSplitSurrogate(text.slice(-window), "head"));
    const headWidth = visibleWidth(head);
    const tailWidth = visibleWidth(tail);
    if (headWidth >= start && tailWidth >= end) {
      const headText = sliceByColumn(head, 0, start, true);
      const tailText = end > 0 ? sliceByColumn(tail, Math.max(0, tailWidth - end), end, true) : "";
      return `${headText}\u2026${tailText}`;
    }
    if (window >= text.length) return truncateMiddle(collapseWhitespace(text), cells);
    window *= 2;
  }
}

export type BashSegment =
  | { kind: "space"; text: string }
  | { kind: "op"; text: string }
  | { kind: "cmd"; text: string }
  | { kind: "plain"; text: string }
  | { kind: "dim"; text: string }
  | { kind: "accent"; text: string }
  | { kind: "path"; dir: string; base: string };

const CONTROL_OPS = new Set(["&&", "||", "|&", "|", ";", ";;", "&", "(", "{"]);
const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const QUOTED_RE = /^(['"])([\s\S]*)\1$/;
const OPERATOR_CHARS = new Set(["&", "|", ";", "<", ">", "(", ")", "{", "}"]);

/** Split a shell command into words, whitespace, and operators without ever
 *  treating an operator inside quotes as syntax. Whitespace collapses to one
 *  space: rows show a summarized command anyway, and stable spacing keeps
 *  rendering cheap. */
function tokenizeBash(command: string): { kind: "space" | "op" | "word"; text: string }[] {
  const tokens: { kind: "space" | "op" | "word"; text: string }[] = [];
  const fdRedirect = /\d+(?:>&\d+|>>|>|<)/y;
  const operator = /&&|\|\||\|&|;;|>>|<<<|<<|>|<|\||;|&|\(|\)|\{|\}/y;
  let index = 0;
  while (index < command.length) {
    const char = command[index];
    if (/\s/.test(char)) {
      tokens.push({ kind: "space", text: " " });
      index++;
      while (index < command.length && /\s/.test(command[index])) index++;
      continue;
    }
    fdRedirect.lastIndex = index;
    const fd = fdRedirect.exec(command);
    if (fd) {
      tokens.push({ kind: "op", text: fd[0] });
      index += fd[0].length;
      continue;
    }
    operator.lastIndex = index;
    const op = operator.exec(command);
    if (op) {
      tokens.push({ kind: "op", text: op[0] });
      index += op[0].length;
      continue;
    }
    let end = index;
    let quote: string | null = null;
    while (end < command.length) {
      const current = command[end];
      if (quote) {
        if (current === quote) quote = null;
        end++;
        continue;
      }
      if (current === "'" || current === '"') {
        quote = current;
        end++;
        continue;
      }
      if (current === "\\") {
        end += 2;
        continue;
      }
      if (/\s/.test(current) || OPERATOR_CHARS.has(current)) break;
      end++;
    }
    if (end === index) {
      tokens.push({ kind: "word", text: command[index] });
      index++;
      continue;
    }
    tokens.push({ kind: "word", text: command.slice(index, end) });
    index = end;
  }
  return tokens;
}

/** Inside a word: a URL or a path leaf is the one specific thing (plain), a
 *  bare word is a plain argument, and only the directory part is dim. */
function innerSegments(text: string): BashSegment[] {
  if (URL_RE.test(text)) return [{ kind: "plain", text }];
  if (text.includes("/")) {
    const { dir, base } = splitDirBase(text);
    return [{ kind: "path", dir, base }];
  }
  return [{ kind: "plain", text }];
}

function wordSegments(word: string): BashSegment[] {
  const quoted = QUOTED_RE.exec(word);
  if (quoted) {
    const [, mark, inner] = quoted;
    return [{ kind: "dim", text: mark }, ...innerSegments(inner), { kind: "dim", text: mark }];
  }
  return innerSegments(word);
}

function argumentSegments(word: string): BashSegment[] {
  if (word === "-" || word === "--" || word.startsWith("-")) {
    const eq = word.indexOf("=");
    const value = eq > 0 ? word.slice(eq + 1) : "";
    if (value.includes("/")) {
      return [{ kind: "dim", text: word.slice(0, eq + 1) }, ...innerSegments(value)];
    }
    return [{ kind: "dim", text: word }];
  }
  if (NUMBER_RE.test(word)) return [{ kind: "dim", text: word }];
  if (word.startsWith("$") || word.startsWith("`")) return [{ kind: "dim", text: word }];
  return wordSegments(word);
}

/** Style plan for a bash/powershell row: the first word of each simple
 *  command is the command (bold), path leaves are plain, and the rest —
 *  operators, flags, numbers, expansions, directories — is dim. */
/** Style budget: rows truncate to the terminal width, so styling megabytes of
 *  a pathological command only burns repaint time (one margined call per
 *  token). Anything past this is one dim tail plus an ellipsis. */
const BASH_STYLE_BUDGET = 2048;

const BASH_STYLE_TOKENS = 192;

export function bashSegments(command: string): BashSegment[] {
  const text = command ?? "";
  const clipped = text.length > BASH_STYLE_BUDGET;
  const allTokens = tokenizeBash(clipped ? text.slice(0, BASH_STYLE_BUDGET) : text);
  const tokens = allTokens.slice(0, BASH_STYLE_TOKENS);
  // Skip classification of the overflow but keep its text: joining token
  // texts reproduces the summarized command exactly.
  const overflow = allTokens
    .slice(BASH_STYLE_TOKENS)
    .map((token) => token.text)
    .join("");
  const segments: BashSegment[] = [];
  let expectCommand = true;
  for (const token of tokens) {
    if (token.kind === "space") {
      segments.push({ kind: "space", text: " " });
      continue;
    }
    if (token.kind === "op") {
      segments.push({ kind: "op", text: token.text });
      if (CONTROL_OPS.has(token.text)) expectCommand = true;
      continue;
    }
    if (expectCommand) {
      const assignment = ASSIGNMENT_RE.exec(token.text);
      if (assignment) {
        // VAR=value before the command: the name carries the accent, the
        // assignment itself is metadata and stays quiet.
        segments.push({ kind: "accent", text: assignment[1] });
        segments.push({ kind: "dim", text: `=${assignment[2]}` });
        continue;
      }
      segments.push({ kind: "cmd", text: token.text });
      expectCommand = false;
      continue;
    }
    segments.push(...argumentSegments(token.text));
  }
  if (overflow) segments.push({ kind: "dim", text: `${overflow.trimEnd()}…` });
  else if (clipped) segments.push({ kind: "dim", text: "…" });
  return segments;
}

/** Raw characters collapsed before the style budget applies. A row shows at
 *  most one line and styles at most `BASH_STYLE_BUDGET` characters, so
 *  collapsing more of a pathological command only costs the whole command on
 *  every repaint (33ms for a megabyte). */
const BASH_SUMMARY_WINDOW = 4096;

export function summarizeBashCommand(command: string): string {
  const text = command ?? "";
  return collapseWhitespace(text.length > BASH_SUMMARY_WINDOW ? safeHead(text, BASH_SUMMARY_WINDOW) : text);
}

interface ReadLineParts {
  dir: string;
  base: string;
  range: string;
}

export function readLineParts(args: {
  path?: unknown;
  file_path?: unknown;
  offset?: number | null;
  limit?: number | null;
}): ReadLineParts {
  const raw = typeof args?.file_path === "string" ? args.file_path : typeof args?.path === "string" ? args.path : "";
  const { dir, base } = splitDirBase(raw);
  return { dir, base, range: formatLineRange(args?.offset, args?.limit) };
}

/** Per-value cap for the expanded fallback cell. Opening a row is an
 *  explicit request for its content, but a multi-megabyte foreign argument
 *  must not freeze the renderer or allocate its whole JSON form. */
const FALLBACK_VALUE_CHARS = 4096;

/** Bounded JSON serializer: walks only as much of the value as can fit,
 *  instead of calling JSON.stringify on the whole megabyte and slicing the
 *  result. Small values are byte-identical to JSON.stringify's compact/2-space
 *  forms. Circular paths become "[Circular]"; shared non-circular references
 *  serialize twice (only the active recursion path is tracked). */
function boundedJson(value: unknown, pretty: boolean): string {
  let remaining = FALLBACK_VALUE_CHARS;
  let nodes = 0;
  const active = new WeakSet<object>();
  const emit = (text: string): string => {
    if (remaining <= 0) return "";
    if (text.length <= remaining) {
      remaining -= text.length;
      return text;
    }
    const cut = `${safeHead(text, Math.max(0, remaining - 1))}…`;
    remaining = 0;
    return cut;
  };
  const indent = (depth: number): string => (pretty ? "  ".repeat(depth) : "");
  const serialize = (current: unknown, depth: number): string | undefined => {
    if (remaining <= 0) return undefined;
    if (nodes++ > 512) return emit("…");
    if (current === null) return emit("null");
    const kind = typeof current;
    if (kind === "string") {
      const text = current as string;
      if (text.length <= remaining - 2) return emit(JSON.stringify(text));
      return emit(JSON.stringify(`${safeHead(text, Math.max(0, remaining - 2))}…`));
    }
    if (kind === "number") return emit(Number.isFinite(current as number) ? String(current) : "null");
    if (kind === "boolean") return emit(String(current));
    if (kind !== "object") return undefined;
    const object = current as Record<string, unknown>;
    if (active.has(object)) return emit('"[Circular]"');
    if (depth > 12) return emit('"…"');
    active.add(object);
    try {
      if (typeof (object as { toJSON?: unknown }).toJSON === "function") {
        try {
          return serialize((object as { toJSON: () => unknown }).toJSON(), depth + 1);
        } catch {
          return undefined;
        }
      }
      if (Array.isArray(object)) {
        const empty = object.length === 0;
        let out = emit(empty ? "[]" : "[");
        if (empty || remaining <= 0) return out;
        let first = true;
        let omitted = false;
        const limit = Math.min(object.length, 512);
        for (let i = 0; i < limit; i++) {
          if (remaining <= 0) {
            omitted = true;
            break;
          }
          let child = serialize(object[i], depth + 1);
          if (child === undefined) {
            if (remaining <= 0) {
              omitted = true;
              break;
            }
            child = emit("null");
            if (child === "") {
              omitted = true;
              break;
            }
          }
          if (!first) out += emit(pretty ? ",\n" : ",");
          else if (pretty) out += emit("\n");
          if (pretty) out += emit(indent(depth + 1));
          out += child;
          first = false;
        }
        if (object.length > limit) omitted = true;
        if (omitted && remaining > 0 && !first) out += emit(pretty ? ",\n…" : ",…");
        if (pretty) out += emit(`\n${indent(depth)}]`);
        else out += emit("]");
        return out;
      }
      const keys = Object.keys(object);
      const empty = keys.length === 0;
      let out = emit(empty ? "{}" : "{");
      if (empty || remaining <= 0) return out;
      let first = true;
      let omitted = false;
      const limit = Math.min(keys.length, 512);
      for (let i = 0; i < limit; i++) {
        if (remaining <= 0) {
          omitted = true;
          break;
        }
        const key = keys[i]!;
        const child = serialize(object[key], depth + 1);
        if (child === undefined) continue;
        if (!first) out += emit(pretty ? ",\n" : ",");
        else if (pretty) out += emit("\n");
        const keyJson = JSON.stringify(key.slice(0, 64));
        if (pretty) out += emit(`${indent(depth + 1)}${keyJson}: `);
        else out += emit(`${keyJson}:`);
        out += child;
        first = false;
      }
      if (keys.length > limit) omitted = true;
      if (omitted && remaining > 0 && !first) out += emit(pretty ? ",\n…" : ",…");
      if (pretty) out += emit(`\n${indent(depth)}}`);
      else out += emit("}");
      return out;
    } finally {
      active.delete(object);
    }
  };
  try {
    const out = serialize(value, 0);
    if (out === undefined) return String(value);
    return out.length > FALLBACK_VALUE_CHARS ? `${safeHead(out, FALLBACK_VALUE_CHARS - 1)}…` : out;
  } catch {
    try {
      return safeHead(String(value), FALLBACK_VALUE_CHARS);
    } catch {
      return "";
    }
  }
}

/** Arguments as Pi's fallback call renderer shows them: one `key=value` line
 *  when collapsed (capped like Pi, at 100 chars), one `key: value` per line
 *  when expanded. Bounded: a megabyte argument costs its head only. */
export function fallbackArgsText(args: unknown, expanded: boolean, maxChars = 100): string {
  if (args == null) return "";
  const limit = Math.max(0, Math.floor(Number.isFinite(maxChars) ? maxChars : 100));
  if (limit <= 0) return "";
  const entries = typeof args === "object" && !Array.isArray(args)
    ? Object.entries(args as Record<string, unknown>)
    : [["args", args] as [string, unknown]];
  if (entries.length === 0) return "";
  if (expanded) {
    return entries.map(([key, value]) => {
      const text = typeof value === "string"
        ? (value.length > FALLBACK_VALUE_CHARS
          ? `${safeHead(value, FALLBACK_VALUE_CHARS)}…`
          : value)
        : boundedJson(value, true);
      return `  ${key}: ${text.replace(/\t/g, "   ").replace(/\r/g, "").split("\n").join("\n    ")}`;
    }).join("\n");
  }
  const pieces: string[] = [];
  let used = 0;
  for (const [key, value] of entries) {
    // Stringify the head of a long string/array instead of a megabyte of it.
    const shown = typeof value === "string"
      ? JSON.stringify(safeHead(value, 256))
      : boundedJson(value, false);
    const piece = `${key}=${shown}`;
    const sep = pieces.length > 0 ? 1 : 0;
    if (used + sep + piece.length <= limit) {
      pieces.push(piece);
      used += sep + piece.length;
      continue;
    }
    if (pieces.length === 0) {
      if (limit <= 3) return safeHead(piece, limit);
      return `${safeHead(piece, limit - 3)}...`;
    }
    const joined = pieces.join(" ");
    const room = limit - joined.length - 1 - 3;
    if (room > 0) return `${joined} ${safeHead(piece, room)}...`;
    if (limit <= 3) return safeHead(joined, limit);
    return `${safeHead(joined, limit - 3)}...`;
  }
  return pieces.join(" ");
}

/** The first lines of a result and how many are left: Pi previews ten lines
 *  until the cell is expanded. */
export function previewLines(text: string, expanded: boolean, limit = 10): { lines: string[]; remaining: number } {
  if (expanded) {
    const all = text.split("\n");
    return { lines: all, remaining: 0 };
  }
  // Collapsed: count newlines once, but allocate only the previewed lines.
  // `split("\n")` on a multi-megabyte result allocated thousands of
  // strings just to show ten.
  const maxLines = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  let total = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) total++;
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length && lines.length < maxLines; i++) {
    if (text.charCodeAt(i) !== 10) continue;
    lines.push(text.slice(start, i));
    start = i + 1;
  }
  if (maxLines > 0 && lines.length < maxLines && start <= text.length) lines.push(text.slice(start));
  return { lines, remaining: Math.max(0, total - lines.length) };
}

/** True when the message carries at least one non-blank thinking block.
 *  Stops at the first hit: hot paths only need the yes/no answer, not the
 *  joined text. */
export function hasThinkingText(message: unknown): boolean {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    const candidate = block as { type?: unknown; thinking?: unknown } | null | undefined;
    return candidate?.type === "thinking" &&
      typeof candidate.thinking === "string" &&
      candidate.thinking.trim() !== "";
  });
}

/** One maximal run of adjacent thinking blocks, starting at `start`.
 *  Pi coalesces adjacent thinking blocks into one hidden label/run; a
 *  non-thinking block (text, tool call) ends the run. Blank-only runs are
 *  reported as !nonBlank and never consume a run index. */
function scanThinkingRun(
  content: unknown[],
  start: number,
): { end: number; nonBlank: boolean } {
  let end = start;
  let nonBlank = false;
  for (; end < content.length; end++) {
    const peer = content[end] as { type?: unknown; thinking?: unknown } | null | undefined;
    if (peer?.type !== "thinking") break;
    if (typeof peer.thinking === "string" && peer.thinking.trim() !== "") nonBlank = true;
  }
  return { end, nonBlank };
}

/** The non-blank thinking runs of one assistant message, in content order.
 *  Adjacent thinking blocks are one run (Pi renders them as one hidden label);
 *  a run separated by text or a tool call is a separate block and gets its
 *  own preview row and header count. */
export function extractThinkingRuns(message: unknown): string[] {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const runs: string[] = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i] as { type?: unknown; thinking?: unknown } | null | undefined;
    if (block?.type !== "thinking") continue;
    const { end, nonBlank } = scanThinkingRun(content, i);
    if (nonBlank) {
      const parts: string[] = [];
      for (let j = i; j < end; j++) {
        const peer = content[j] as { thinking?: unknown } | null | undefined;
        if (typeof peer?.thinking === "string" && peer.thinking.trim() !== "") {
          parts.push(peer.thinking);
        }
      }
      runs.push(parts.join("\n\n"));
    }
    i = end - 1;
  }
  return runs;
}

export function thinkingRunCount(message: unknown): number {
  return extractThinkingRuns(message).length;
}

/** True when a content array renders any visible text block. The one
 *  predicate shared by row labels, detach planning, and wrap spacing. */
export function hasVisibleText(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(isVisibleTextBlock);
}

/** True when a visible prose block comes after a non-blank thinking run.
 *  That prose starts the answer, so the thinking is done even while Pi's
 *  assistant message is still streaming. */
export function hasProseAfterThinking(message: unknown): boolean {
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

/** True when prose comes before a non-blank thinking run: the thinking must
 *  stay below that prose, so a standalone block above the row would lie. */
export function hasProseBeforeThinking(message: unknown): boolean {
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

export function extractThinkingText(message: {
  role?: unknown;
  content?: unknown;
}): string | undefined {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  const runs = extractThinkingRuns(message);
  if (runs.length === 0) return undefined;
  return runs.join("\n\n");
}

/** True when Pi's AssistantMessageComponent draws its own stop notice below
 *  the message content: the truncation line for `length` (always, even with
 *  tool calls), or the error/abort line when the message carries no tool
 *  calls (tool-bearing error messages put that text on the tool rows
 *  instead). Those lines are transcript-visible blocks, so a run must not
 *  merge tools across them. */
export function hasAssistantStopNotice(message: {
  content?: unknown;
  stopReason?: unknown;
} | null | undefined): boolean {
  if (!message || typeof message !== "object") return false;
  const stop = message.stopReason;
  if (stop === "length") return true;
  if (stop !== "aborted" && stop !== "error") return false;
  const content = message.content;
  const hasToolCalls = Array.isArray(content) &&
    content.some((block) => (block as { type?: unknown } | null | undefined)?.type === "toolCall");
  return !hasToolCalls;
}

/** Does anything visible render ABOVE this message's first tool call?
 *  Only visible prose/custom text counts: hidden thinking renders as a
 *  one-line label that detach absorbs into the run, so it must never split
 *  it. A visible stop notice (length, or a tool-less error/abort line)
 *  renders below the content but still above anything this message names
 *  next, so it splits too. Content after the first tool call renders below
 *  the rows and does not split them. */
export function hasLeadingVisibleContent(message: {
  role?: unknown;
  content?: unknown;
  stopReason?: unknown;
}): boolean {
  // Hidden thinking is NOT visible content: it renders as a one-line label
  // that detach absorbs into the run, so it must never split one. Only
  // prose (or anything else that paints above the tools) is a breakpoint.
  if (!message || message.role !== "assistant") return false;
  if (hasAssistantStopNotice(message) && message.stopReason === "length") return true;
  if (!Array.isArray(message.content)) return hasAssistantStopNotice(message);
  for (const block of message.content) {
    const candidate = block as
      | { type?: unknown; text?: unknown }
      | null
      | undefined;
    if (candidate?.type === "toolCall") return false;
    if (candidate?.type === "text" && typeof candidate.text === "string" && candidate.text.trim()) {
      return true;
    }
  }
  return hasAssistantStopNotice(message);
}

/** Exact width for the one-line thinking label. The label renders inside a
 *  Text with outputPad (each side) inside the transcript ScrollView, which
 *  reserves 1 column for the always-on scrollbar — so exactly
 *  columns-1-2*outputPad. Shorter leaves the count short of the right edge,
 *  longer wraps the tail onto a second line. Measured against the real
 *  components. */
export function labelBudget(stdoutColumns?: unknown, outputPad = 1): number {
  const cols =
    typeof stdoutColumns === "number" && Number.isFinite(stdoutColumns) && stdoutColumns > 0
      ? Math.floor(stdoutColumns)
      : 80;
  const pad = outputPad === 0 ? 0 : 1;
  // Pi renders at the terminal width, and the label sits in a Text with `pad`
  // columns on each side. One column is held back on purpose: a label built
  // for a wider terminal (before a resize) must not exactly fill the line,
  // or Text word-wraps the trailing count onto a second line. The resize
  // relabel removes stale labels; this margin makes even a stale one safe.
  // Collapsed tool rows end their count on the same column (width-pad-1).
  return Math.max(16, cols - 1 - 2 * pad);
}

/** Right-align `right` within `width` after `left`, truncating left if needed. */
export function padLabel(left: string, right: string, width: number): string {
  if (!Number.isFinite(width)) width = 0;
  width = Math.max(0, Math.floor(width));
  const rightWidth = visibleWidth(right);
  const gap = width - visibleWidth(left) - rightWidth;
  if (gap >= 1) return `${left}${" ".repeat(gap)}${right}`;
  if (gap === 0) return `${left}${right}`;
  if (width === 0) return "";
  if (rightWidth >= width) return truncateMiddle(right, width);
  const maxLeft = Math.max(1, width - rightWidth - 4);
  return `${truncateMiddle(left, maxLeft)} ${right}`;
}

export function searchParts(args: {
  pattern?: unknown;
  path?: unknown;
}): { pattern: string; path: string } {
  return {
    pattern: typeof args?.pattern === "string" ? args.pattern : "",
    path: typeof args?.path === "string" ? args.path : "",
  };
}

export function lsParts(args: { path?: unknown }): { path: string } {
  return { path: typeof args?.path === "string" ? args.path : "" };
}

/** Ends an italic run from inside the label: Pi renders the hidden-thinking
 *  label as chalk.italic(theme.fg("thinkingText", label)) — the entire label
 *  — so the count can only escape the italic from within the string. It must
 *  NOT be a bare SGR 23: chalk 6 rewrites every close code it finds in its
 *  input into close+open, which would re-enable italic right after the reset.
 *  `23;23` is the same attribute twice, so chalk does not recognise it as a
 *  close, terminals process it left to right and end up italic-off, and it
 *  leaves the foreground color alone. Escape bytes add no visible width. */
const ITALIC_OFF = "\x1b[23;23m";

/** One-line thinking label sized to the live terminal: middle-truncated
 *  preview with the char count pinned right. No "Thinking" prefix — the
 *  row's position already says what it is. The preview is italic (Pi's
 *  wrapper); the count is not. */
export function thinkingLabelForWidth(thinking: string, stdoutColumns?: unknown, outputPad = 1): string {
  const width = labelBudget(stdoutColumns, outputPad);
  const count = formatCharCount(thinking.length);
  const preview = thinkingPreview(thinking, Math.max(8, width - visibleWidth(count) - 1));
  const padded = padLabel(preview, count, width);
  // padLabel always ends with the ASCII count; re-insert it after the italic
  // off. The count is ASCII, so slicing by its length is safe even when the
  // preview is CJK/emoji.
  return `${padded.slice(0, padded.length - count.length)}${ITALIC_OFF}${count}`;
}

export function textCharCount(
  blocks: Array<{ type?: unknown; text?: unknown }> | undefined | null,
): number {
  if (!Array.isArray(blocks)) return 0;
  let total = 0;
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") total += block.text.length;
  }
  return total;
}

/** One argument of a generic row, rendered as a single-line `key=value`
 *  pair. `value` is already serialized (quoted strings, bare numbers,
 *  compact JSON for collections). */
export interface GenericPair {
  key: string;
  value: string;
}

/** A generic row's content: the argument that names what the tool acts on
 *  (`key`/`primary`), and every other argument. */
export interface GenericRow {
  key: string;
  primary: string;
  pairs: GenericPair[];
}

/** A row shows the head of a value; never stringify a whole megabyte. */
const ROW_VALUE_CHARS = 256;
/** Stop collecting pairs once they can no longer fit any sane row. */
const ROW_PAIRS_CHARS = 512;
/** A row's primary argument is a glance, not a paragraph. */
const ROW_PRIMARY_WORDS = 12;
/** The first telling argument wins: what the tool acts on, then what it is,
 *  then where, then the payload. */
const ROW_PRIMARY_KEYS = [
  "name", "target", "targets", "description", "title", "query", "url",
  "path", "file_path", "pattern", "prompt", "task", "message",
];
/** Prompts and messages are multi-line: their first line is the intent. */
const ROW_FIRST_LINE = new Set(["prompt", "message", "task"]);

/** JSON head for nested values: exact for normal arguments, bounded for
 *  pathological ones. The string path in `rowValue` handles plain strings;
 *  this keeps an object/array from serializing a megabyte before the row
 *  cap can reject it. Circular references become "[Circular]" instead of
 *  throwing out of a render. */
const ROW_VALUE_NODES = 32;
const ROW_VALUE_DEPTH = 4;
function boundedJsonValue(value: unknown): string | undefined {
  const active = new WeakSet<object>();
  let left = ROW_VALUE_CHARS;
  let nodes = 0;
  const trim = (value: unknown, depth: number): unknown => {
    if (left <= 0 || nodes >= ROW_VALUE_NODES) return undefined;
    nodes++;
    if (typeof value === "string") {
      if (value.length <= left) {
        left -= value.length;
        return value;
      }
      const head = safeHead(value, Math.max(0, left - 1));
      left = 0;
      return `${head}…`;
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value !== "object") return undefined;
    if (active.has(value)) return "[Circular]";
    active.add(value);
    try {
      if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
        return trim((value as { toJSON: () => unknown }).toJSON(), depth + 1);
      }
      if (depth >= ROW_VALUE_DEPTH) return "…";
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const item of value) {
          if (left <= 0 || nodes >= ROW_VALUE_NODES) break;
          out.push(trim(item, depth + 1));
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (left <= 0 || nodes >= ROW_VALUE_NODES) break;
        const shown = key.slice(0, 64);
        left -= shown.length + 4;
        out[shown] = trim(item, depth + 1);
      }
      return out;
    } finally {
      active.delete(value);
    }
  };
  try {
    return JSON.stringify(trim(value, 0));
  } catch {
    return undefined;
  }
}

/** Rows are one line: flatten whitespace before quoting, so a multi-line
 *  message reads as prose instead of `\n` escapes. */
function rowValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return JSON.stringify(safeHead(value, ROW_VALUE_CHARS).replace(/\s+/g, " ").trim());
  }
  if (value === undefined) return undefined;
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return boundedJsonValue(value);
}

/** The remaining arguments as pairs, in the tool's declared order, skipping
 *  the one promoted to the primary. Bound: values are sliced, and the pair
 *  list stops once it exceeds any row. */
function rowPairs(
  record: Record<string, unknown>,
  skip: string | ReadonlySet<string>,
  cap = ROW_PAIRS_CHARS,
): GenericPair[] {
  const skipAll = typeof skip === "string" ? undefined : skip;
  const pairs: GenericPair[] = [];
  let used = 0;
  for (const [key, value] of Object.entries(record)) {
    if (skipAll ? skipAll.has(key) : key === skip) continue;
    const text = rowValue(value);
    if (text === undefined) continue;
    if (used + key.length + text.length > cap) break;
    pairs.push({ key, value: text });
    used += key.length + text.length + 2;
  }
  return pairs;
}

/** A generic row for a tool that ships no renderer: the primary argument
 *  plain, every other argument as a dim `key=value` pair. */
export function genericToolRow(args: unknown): GenericRow {
  const empty: GenericRow = { key: "", primary: "", pairs: [] };
  if (!args || typeof args !== "object" || Array.isArray(args)) return empty;
  const record = args as Record<string, unknown>;
  const squash = (value: unknown): string =>
    typeof value === "string" ? safeHead(value, 4096).replace(/\s+/g, " ").trim() : "";
  const command = squash(record.command) || squash(record.cmd);
  if (command) {
    return {
      key: "command",
      primary: summarizeBashCommand(command),
      pairs: rowPairs(record, new Set(["command", "cmd"])),
    };
  }
  for (const key of ROW_PRIMARY_KEYS) {
    const value =
      key === "targets"
        ? (Array.isArray(record.targets) ? record.targets : [record.targets])
            .map((item) => squash(item))
            .filter(Boolean)
            .join(", ")
        : squash(ROW_FIRST_LINE.has(key) && typeof record[key] === "string"
            ? (record[key] as string).split("\n")[0]
            : record[key]);
    if (!value) continue;
    return { key, primary: value.split(" ").slice(0, ROW_PRIMARY_WORDS).join(" "), pairs: rowPairs(record, key) };
  }
  // Nothing on the telling list: the arguments themselves are the row.
  return { key: "", primary: "", pairs: rowPairs(record, "") };
}

/** The arguments a live row's summary does not show, as pairs: while a call
 *  is still being written there is no result to count, and a builtin summary
 *  (a path, a command) stops changing long before the call is complete. */
export function extraArgPairs(args: unknown, shown: readonly string[]): GenericPair[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  return rowPairs(args as Record<string, unknown>, new Set(shown));
}

/** How much text the model has written for this call: string values (and the
 *  strings of array arguments) only. Lengths are O(1) reads, so a megabyte
 *  body costs the same as a path — this runs on every frame. */
export function argsTextChars(args: unknown): number {
  if (!args || typeof args !== "object" || Array.isArray(args)) return 0;
  let total = 0;
  for (const value of Object.values(args as Record<string, unknown>)) {
    if (typeof value === "string") total += value.length;
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") total += item.length;
    }
  }
  return total;
}

/** Whether a message renders a block in the transcript between tool rows.
 *  Custom messages with `display: false` are hidden entirely, and Pi never
 *  renders system messages — a run must not split across either, or the split
 *  shows as a blank line with nothing between the rows. */
export function isVisibleMessage(role: unknown, display?: unknown): boolean {
  if (role === "system") return false;
  if (role === "custom") return display !== false;
  return true;
}

/** Group history tool calls into shared runs, mirroring the live layout:
 *  contiguous own tools with no visible content between them share a run,
 *  so the rebuild renders them gapless. Anything visible (prose, thinking,
 *  foreign stock blocks, other roles) splits — merging across it would lift
 *  rows above their own context. toolResult entries are skipped: they render
 *  inside the tool component, never between rows. Returns toolCallId groups
 *  in transcript order; entries the planner cannot place keep single runs. */
export function planToolRuns(
  entries: Array<{ type?: unknown; message?: unknown; summary?: unknown; display?: unknown }> | undefined | null,
  isOwnTool: (name: string) => boolean,
): string[][] {
  const groups: string[][] = [];
  const seenIds = new Set<string>();
  let current: string[] = [];
  const boundary = () => {
    if (current.length > 0) groups.push(current);
    current = [];
  };
  // Split ONLY on messages to the user (user messages, agent prose,
  // visible customs). Hidden thinking is never a breakpoint: it detaches
  // into the run, so consecutive think→tool turns merge into one block.
  const visible = (part: unknown): boolean => isVisibleTextBlock(part);
  if (!Array.isArray(entries)) return groups;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "custom_message") {
      const custom = entry as { display?: unknown };
      if (isVisibleMessage("custom", custom.display)) boundary();
      continue;
    }
    // Compaction/branch summaries render as visible Markdown rows. They are
    // boundaries even though they carry no `message` field. An empty summary
    // draws nothing, so it must not open a blank gap.
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      if (typeof entry.summary === "string" && entry.summary.trim() !== "") boundary();
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: unknown; content?: unknown } | undefined;
    if (!message || typeof message !== "object") continue;
    if (message.role === "toolResult") continue;
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      if (isVisibleMessage(message.role)) boundary();
      continue;
    }
    // Mirror hasLeadingVisibleContent: only visible prose BEFORE the first
    // tool call splits. Live traceOnMessageUpdate stops scanning at the first
    // toolCall, so text between or after tool calls never starts a new run;
    // treating it as a split here made restore disagree with the live screen.
    const parts = message.content;
    const stopNotice = hasAssistantStopNotice(message);
    let firstTool = -1;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as { type?: unknown } | undefined;
      if (part?.type === "toolCall") {
        firstTool = i;
        break;
      }
    }
    // No tool calls at all: a prose-only or stop-notice row is a visible
    // row of its own, so it breaks the run (thinking-only renders no row:
    // no break).
    if (firstTool < 0) {
      if (stopNotice || parts.some(visible)) boundary();
      continue;
    }
    // A length notice renders above this message's own tools even when
    // there is no text block; a tool-less abort/error has no tools here.
    if (stopNotice) boundary();
    for (let i = 0; i < firstTool; i++) {
      if (visible(parts[i])) {
        if (!stopNotice) boundary();
        break;
      }
    }
    for (let i = firstTool; i < parts.length; i++) {
      const part = parts[i] as { type?: unknown; id?: unknown; name?: unknown } | undefined;
      if (part?.type !== "toolCall") continue;
      const id = typeof part.id === "string" && part.id ? part.id : undefined;
      const name = typeof part.name === "string" ? part.name : "";
      if (!isOwnTool(name)) {
        // Foreign tools render their own stock block even without an id:
        // rows never span it.
        boundary();
        continue;
      }
      if (!id) {
        // A mounted own tool without an id still renders a component; the
        // run must not span it or two adjacent rows would hide it.
        boundary();
        continue;
      }
      // A rebuilt/forked branch can repeat a toolCall id. One entry can
      // name only one run; placing it twice made two run arrays own the
      // same row and the earlier header paint without it.
      if (!seenIds.has(id)) {
        seenIds.add(id);
        current.push(id);
      }
    }
  }
  boundary();
  return groups;
}

/** Whether a content block renders visible text. One predicate for the
 *  planner, the detach scan, and the labels walk: three copies of this test
 *  disagreed on whitespace-only blocks before. */
export function isVisibleTextBlock(block: unknown): boolean {
  const candidate = block as { type?: unknown; text?: unknown } | null | undefined;
  return candidate?.type === "text" &&
    typeof candidate.text === "string" &&
    candidate.text.trim() !== "";
}

/** Content facts shared by both detach predicates: one pass over the
 *  message mirroring AssistantMessageComponent.updateContent. Text renders
 *  per non-blank block; consecutive thinking blocks coalesce into runs
 *  (blank-only runs are skipped and never consume a run index); toolCall
 *  blocks render nothing. `allHidden` is false when any non-blank run is
 *  visible, so a caller can refuse to hide only part of a message. */
interface ThinkingScan {
  hasVisibleText: boolean;
  hasToolCalls: boolean;
  hiddenRuns: number;
  allHidden: boolean;
}

function scanThinkingContent(
  message: {
    content?: Array<{ type?: string; text?: string; thinking?: string }>;
  } | null | undefined,
  hideThinkingBlock: boolean,
  thinkingVisibilityOverrides?: Map<number, boolean> | Record<number, boolean> | null,
): ThinkingScan | undefined {
  const content = message?.content;
  if (!Array.isArray(content)) return undefined;
  let visible = false;
  let hasToolCalls = false;
  let runIndex = 0;
  let hiddenRuns = 0;
  let allHidden = true;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (isVisibleTextBlock(block)) {
      visible = true;
    } else if (block?.type === "toolCall") {
      hasToolCalls = true;
    } else if (block?.type === "thinking") {
      const { end, nonBlank } = scanThinkingRun(content, i);
      i = end - 1;
      if (!nonBlank) continue;
      const override =
        thinkingVisibilityOverrides instanceof Map
          ? thinkingVisibilityOverrides.get(runIndex)
          : thinkingVisibilityOverrides?.[runIndex];
      if ((override ?? hideThinkingBlock) !== true) allHidden = false;
      else hiddenRuns++;
      runIndex++;
    }
  }
  return { hasVisibleText: visible, hasToolCalls, hiddenRuns, allHidden };
}

/** Shared veto chain for both detach modes. Whole-row detach also refuses
 *  visible text; partial detach keeps the prose and only removes the hidden
 *  thinking children. Requiring a terminal stop reason keeps a streaming
 *  row's prose from being lost after the thinking. */
function detachSafety(
  message: {
    content?: Array<{ type?: string; text?: string; thinking?: string }>;
    stopReason?: string;
  } | null | undefined,
  hideThinkingBlock: boolean,
  thinkingVisibilityOverrides: Map<number, boolean> | Record<number, boolean> | null | undefined,
  allowVisibleText: boolean,
): boolean {
  const scan = scanThinkingContent(message, hideThinkingBlock, thinkingVisibilityOverrides);
  if (!scan) return false;
  if (!allowVisibleText && scan.hasVisibleText) return false;
  if (scan.hiddenRuns === 0 || !scan.allHidden) return false;
  const stop = message?.stopReason;
  if (stop == null || stop === "" || stop === "pending" || stop === "length") return false;
  // A tool-less abort/error row carries Pi's own "Operation aborted" /
  // "Error: ..." line, so whole-row detach would erase it — but partial
  // detach leaves that line mounted while only the thinking children move
  // into the run. The veto therefore applies to whole rows only.
  if (!allowVisibleText && !scan.hasToolCalls && (stop === "aborted" || stop === "error")) return false;
  return true;
}

/** Detach-safety predicate: detaching this assistant component from the
 *  transcript tree hides nothing but hidden-thinking label rows (plus the
 *  ignorable blank spacers Pi puts around them). Requires at least one
 *  hidden thinking run, no visible text, and a completed message; length
 *  stops always stay (their truncation notice would be lost), and tool-less
 *  abort/error rows stay whole (their "Operation aborted" / "Error: ..."
 *  line would be lost) — those fall back to partial detach, which leaves
 *  the line mounted while the thinking still joins its run. */
export function isSafeToDetach(
  message: {
    content?: Array<{ type?: string; text?: string; thinking?: string }>;
    stopReason?: string;
  } | null | undefined,
  hideThinkingBlock: boolean,
  thinkingVisibilityOverrides?: Map<number, boolean> | Record<number, boolean> | null,
): boolean {
  return detachSafety(message, hideThinkingBlock, thinkingVisibilityOverrides, false);
}

/** Strip SGR color codes plus OSC hyperlink sequences. Rows carry both. */
export function stripAnsi(line: string): string {
  const text = String(line ?? "");
  try {
    return stripTerminalSequences(text);
  } catch {
    return text
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  }
}

/** Partial-detach predicate: the thinking children of a MIXED message
 *  (visible prose plus hidden thinking) may be removed while the prose
 *  stays mounted. Same vetoes as whole-row detach except the visible-text
 *  veto — and except tool-less abort/error: Pi's "Operation aborted" /
 *  "Error: ..." line stays mounted (only the thinking children go), so
 *  the thinking still joins its run while the interrupt stays visible.
 *  Requires every thinking run hidden (all-or-nothing keeps the stashed
 *  text exact), and the message must be completed, so streaming labels
 *  never flicker between the row and the run. */
export function isPartialSafeToDetach(
  message: {
    content?: Array<{ type?: string; text?: string; thinking?: string }>;
    stopReason?: string;
  } | null | undefined,
  hideThinkingBlock: boolean,
  thinkingVisibilityOverrides?: Map<number, boolean> | Record<number, boolean> | null,
): boolean {
  return detachSafety(message, hideThinkingBlock, thinkingVisibilityOverrides, true);
}

/** Run-level header: `4 read · 1 thinking`. Groups tool names in first-seen
 *  order, thinking appended last. Empty run renders nothing. */
export function summarizeRun(names: readonly string[], thinkingCount = 0): string {
  const counts = new Map<string, number>();
  for (const name of names) {
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [name, n] of counts) parts.push(`${n} ${name}`);
  if (thinkingCount > 0) parts.push(`${thinkingCount} thinking`);
  return parts.join(" · ");
}

/** Run duration for the header right column: `12s`, `5m36s`, `1h2m`.
 *  Integer seconds (no flicker); undefined/negative/NaN renders blank. */
export function formatRunDuration(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rest = secs % 60;
  if (mins < 60) return `${mins}m${rest}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h${mins % 60}m`;
}
