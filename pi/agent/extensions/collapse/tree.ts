/** Tiny tree-shape helpers shared by the wrap, detach, and labels passes.
 *
 *  Pi's components are duck-typed by class name, never `instanceof`: jiti
 *  loads modules more than once, so an instance can come from a different
 *  module copy. dist ships unminified, so constructor names hold; anything
 *  unrecognised fails closed (callers treat it as opaque content).
 */

/** Class name of a node, or undefined when the shape is unreadable. */
export function classNameOf(node: unknown): string | undefined {
  try {
    if (!node || typeof node !== "object") return undefined;
    const name = (node as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/** A pi-tui `Spacer`: renders exactly one blank line, carries no content. */
export function isSpacerLike(node: unknown): boolean {
  return classNameOf(node) === "Spacer";
}

/** Pi's hidden-thinking child: a MouseRegion wrapping a Text label. Visible
 *  thinking wraps a Markdown child instead, so excluding Markdown keeps this
 *  structural test safe for expanded overrides. */
export function isHiddenThinkingRegion(node: unknown): boolean {
  try {
    if (!node || typeof node !== "object") return false;
    const mouse = node as { onMouse?: unknown; child?: { text?: unknown; setText?: unknown } };
    const child = mouse.child;
    if (!child || typeof child.text !== "string") return false;
    if (classNameOf(child) === "Markdown") return false;
    return typeof mouse.onMouse === "function" || typeof child.setText === "function";
  } catch {
    return false;
  }
}
