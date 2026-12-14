// One collapsed line: the shared visual grammar for run headers, data rows,
// footers, and standalone thinking blocks. Kept separate from rows.ts so the
// label/detach path can render a block without importing the tool pipeline.
import { Markdown, Text, sliceByColumn, visibleWidth, type Component, type MarkdownTheme } from "@earendil-works/pi-tui";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { ROW_RAIL, WHEEL_FRAMES, wheelFrameAt } from "./logic.js";
import { currentColumns } from "./settings.js";

const COUNT_GAP = 2;

/** Safe theme decorations shared by every collapse surface. A theme that
 *  lacks a style (or throws) degrades to plain text instead of failing the
 *  render. */
export function italicText(theme: any, text: string): string {
  try {
    return (typeof theme?.italic === "function" ? theme.italic(text) : text) ?? text;
  } catch {
    return text;
  }
}

export function quietText(theme: any, text: string): string {
  try {
    return italicText(theme, theme?.fg("thinkingText", text));
  } catch {
    return text;
  }
}

export function dimText(theme: any, text: string): string {
  try {
    return theme?.fg("dim", text) ?? text;
  } catch {
    return text;
  }
}

function safeFg(theme: any, token: string, text: string): string {
  try {
    return (typeof theme?.fg === "function" ? theme.fg(token, text) : text) ?? text;
  } catch {
    return text;
  }
}

/** Cheap style fingerprint for cache invalidation. Pi's theme is a stable
 *  Proxy whose getters swap palettes behind the same object identity; sampling
 *  a few rendered styles catches a theme switch without an event hook. */
export function themeFingerprint(theme: any): string {
  if (!theme || typeof theme !== "object") return "";
  try {
    return [
      safeFg(theme, "dim", "x"),
      safeFg(theme, "accent", "x"),
      safeFg(theme, "thinkingText", "x"),
      safeFg(theme, "warning", "x"),
      (() => { try { return typeof theme.bg === "function" ? String(theme.bg("toolSuccessBg", "x")) : ""; } catch { return ""; } })(),
      (() => { try { return typeof theme.bold === "function" ? String(theme.bold("x")) : ""; } catch { return ""; } })(),
      (() => { try { return typeof theme.italic === "function" ? String(theme.italic("x")) : ""; } catch { return ""; } })(),
    ].join("\u0000");
  } catch {
    return "";
  }
}

/** Middle-truncate styled text to a visible width: keep the head and the
 *  tail around "…" (end truncation would eat the file name / command
 *  tail that identifies the row). Falls back to a plain slice when the
 *  budget is too small for both sides. */
function truncateMiddleWidth(text: string, maxWidth: number): string {
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth < 4) return sliceByColumn(text, 0, Math.max(0, maxWidth), true);
  const keep = maxWidth - 1;
  const start = Math.ceil(keep / 2);
  const end = keep - start;
  return `${sliceByColumn(text, 0, start, true)}…${sliceByColumn(text, visibleWidth(text) - end, end, true)}`;
}

/** Markdown theme over the active theme. Pi's `getMarkdownTheme()` is
 *  global; this keeps the colors and decorations of the row's theme so the
 *  expanded thinking block matches the visible assistant block (and test
 *  themes keep their markers). Missing decorations degrade to plain text;
 *  syntax highlighting still comes from Pi's global highlighter. */
function thinkingMarkdownTheme(theme: Theme): MarkdownTheme {
  const source = theme as any;
  const fg = (token: string, text: string): string => {
    try {
      return typeof source?.fg === "function" ? source.fg(token, text) : text;
    } catch {
      return text;
    }
  };
  const decorate = (name: string, text: string): string => {
    try {
      return typeof source?.[name] === "function" ? source[name](text) : text;
    } catch {
      return text;
    }
  };
  let highlightCode: MarkdownTheme["highlightCode"];
  try {
    const sourceHighlight = getMarkdownTheme().highlightCode;
    if (typeof sourceHighlight === "function") {
      highlightCode = ((code: string, lang?: string) => {
        try {
          return sourceHighlight(code, lang);
        } catch {
          return code;
        }
      }) as MarkdownTheme["highlightCode"];
    }
  } catch {
    // No global theme/highlighter: plain code blocks are still readable.
  }
  return {
    heading: (text) => fg("mdHeading", text),
    link: (text) => fg("mdLink", text),
    linkUrl: (text) => fg("mdLinkUrl", text),
    code: (text) => fg("mdCode", text),
    codeBlock: (text) => fg("mdCodeBlock", text),
    codeBlockBorder: (text) => fg("mdCodeBlockBorder", text),
    quote: (text) => fg("mdQuote", text),
    quoteBorder: (text) => fg("mdQuoteBorder", text),
    hr: (text) => fg("mdHr", text),
    listBullet: (text) => fg("mdListBullet", text),
    bold: (text) => decorate("bold", text),
    italic: (text) => decorate("italic", text),
    strikethrough: (text) => decorate("strikethrough", text),
    underline: (text) => decorate("underline", text),
    ...(highlightCode ? { highlightCode } : {}),
  };
}

/** Expanded thinking text: the same Markdown renderer and thinking style Pi
 *  uses when thinking is visible. Falls back to plain text if the renderer
 *  cannot be constructed. */
export function thinkingMarkdown(text: string, pad: number, theme: Theme): Component {
  try {
    return new Markdown(text, pad, 0, thinkingMarkdownTheme(theme), {
      color: (value) => {
        try {
          return typeof theme?.fg === "function" ? theme.fg("thinkingText", value) : value;
        } catch {
          return value;
        }
      },
      italic: true,
    });
  } catch {
    return new Text(text, pad, 0);
  }
}

/** Reusable slot for one expanded thinking block. Pi's Markdown render cache
 *  is per instance; constructing a new Markdown every frame re-parsed up to
 *  50KB of text (~4ms+). Callers keep one slot per row/item. */
export interface MarkdownSlot {
  component?: Component;
  text?: string;
  pad?: number;
  theme?: Theme;
  themeKey?: string;
}

/** Return the slot's Markdown, updating its text in place when only the text
 *  changed. Recreates on pad/theme changes (both are baked into the theme
 *  closures and the renderer's indentation). */
export function cachedThinkingMarkdown(
  slot: MarkdownSlot,
  text: string,
  pad: number,
  theme: Theme,
): Component {
  const settable = slot.component as (Component & { setText?: (value: string) => void }) | undefined;
  const themeKey = themeFingerprint(theme);
  if (slot.component && slot.pad === pad && slot.theme === theme && slot.themeKey === themeKey) {
    if (slot.text !== text) {
      slot.text = text;
      if (typeof settable?.setText === "function") settable.setText(text);
      else slot.component = thinkingMarkdown(text, pad, theme);
    }
    return slot.component;
  }
  const component = thinkingMarkdown(text, pad, theme);
  slot.component = component;
  slot.text = text;
  slot.pad = pad;
  slot.theme = theme;
  slot.themeKey = themeKey;
  return component;
}

/** Single collapsed row: styled summary left, char count right-aligned.
 *  Fills to width-outputPad, not width: thinking rows are indented by
 *  Pi's outputPad, so their counts end at W-pad — ending tool rows there
 *  too keeps both counts on the same column. */
export class CollapsedLine implements Component {
  constructor(
    private left: string,
    private right: string,
    private pad = 1,
    private theme?: Theme,
    private live = false,
    private marker?: string,
  ) {}

  /** Column 1 carries the rail — or the wheel while live, or the
   *  run-level marker (`▸`/`▾` header, `▴` footer). With no pad there is
   *  no free cell before the content, but a marker/live control still owns
   *  column 1 and the content moves one cell in: an affordance the user can
   *  see beats preserving alignment on a header/footer-only line. A plain
   *  data row at outputPad=0 still starts on column 1. */
  private prefix(): string {
    const pad = " ".repeat(Math.max(0, this.pad));
    const glyph = this.marker ?? (this.live ? WHEEL_FRAMES[wheelFrameAt()]! : this.pad < 1 ? undefined : ROW_RAIL);
    if (glyph === undefined) return pad;
    const color = this.marker !== undefined ? "accent" : this.live ? "accent" : "dim";
    const styled = this.theme ? safeFg(this.theme, color, glyph) : glyph;
    return this.pad < 1 ? styled : styled + pad.slice(1);
  }

  render(width: number): string[] {
    // The thinking label is sized from the terminal columns, but Pi can hand
    // a component a width one column narrower. Both counts must land on the
    // same column, so derive the target from the SAME source the label uses
    // (labelBudget: pad + (cols-1-2*pad) is the label's last column), and
    // clamp to the render width so a narrower host never overflows.
    if (!Number.isFinite(width) || width <= 0) return [""];
    const safeWidth = Math.floor(width);
    const cols = currentColumns();
    const knownCols = typeof cols === "number" && Number.isFinite(cols) ? cols : safeWidth;
    // Never render wider than the host asked for, even for a degenerate
    // width: Math.max(8, ...) used to overflow a very narrow pane.
    const target = Math.max(1, Math.min(safeWidth, knownCols - 1 - this.pad));
    // No trailing space after the rail: it occupies column 1 alone, so the
    // first content glyph still lands on column 2 — the column Pi's prose
    // (outputPad), hidden-thinking rows (Text pad) and stock tool cells
    // (Box(1, 1)) start on. A row therefore expands into its stock cell
    // without its text moving sideways, and the repeated rail groups a run.
    const prefix = this.prefix();
    const prefixWidth = visibleWidth(prefix);
    const rightWidth = visibleWidth(this.right);
    const leftWidth = visibleWidth(this.left);
    let left = this.left;
    const available = target - prefixWidth - rightWidth - (this.right ? COUNT_GAP : 0);
    if (available >= 1 && leftWidth > available) {
      left = available >= 4
        ? truncateMiddleWidth(this.left, available)
        : sliceByColumn(this.left, 0, available, true);
    }
    const gap = this.right ? Math.max(1, target - prefixWidth - visibleWidth(left) - rightWidth) : 0;
    const line = `${prefix}${left}${" ".repeat(gap)}${this.right}`;
    return [visibleWidth(line) > safeWidth ? sliceByColumn(line, 0, safeWidth, true) : line];
  }

  invalidate(): void {}
}
