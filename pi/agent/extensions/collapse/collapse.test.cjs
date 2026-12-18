// Tests for collapse/index.ts — compact tool renderers + dynamic hidden
// thinking label. Mocks pi + theme; loads TS via jiti with the real bundle
// aliased (same approach as subagents/*.test.cjs).
// Run: node collapse.test.cjs
const path = require("node:path");
const fs = require("node:fs");
const { preserveColumns, takeEnv, withDateNow, withEnv } = require("./test-helpers.cjs");

// Tests own the detach flag: never inherit it from the caller's shell.
const restoreEnv = takeEnv(["COLLAPSE_HIDE_THINKING"]);

/** Clear shared activation slots/timers so the process exits with no live
 *  intervals, regardless of which test activated the extension last. */
function cleanupTestGlobals() {
  for (const slot of ["__collapsePollTick", "__collapseBreatheTick"]) {
    const entry = globalThis[slot];
    try {
      if (entry && entry.timer !== undefined) clearInterval(entry.timer);
    } catch {
      // ignore
    }
    try { delete globalThis[slot]; } catch { /* ignore */ }
  }
  try { delete globalThis.__collapseWrapTool; } catch { /* ignore */ }
}

const { PI, vreq } = require("./test-pi.cjs");
// Deps are nested under the pi package before 1.5.x and hoisted to the release
// root afterwards, so resolve through Node instead of assuming a layout.
const { createJiti } = require(vreq("jiti"));

const HERE = __dirname;
const jiti = createJiti(__filename, {
  interopDefault: true,
  fsCache: true,
  moduleCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": path.join(PI, "dist", "bundle", "index.js"),
    "@earendil-works/pi-tui": vreq("@earendil-works/pi-tui"),
    typebox: require.resolve("typebox", { paths: [PI] }),
  },
});

// Labels tests need isolated state, not a fresh jiti transpile (~25ms each):
// reuse one module instance and call its exported test reset before each use.
let cachedLabelsModule;
async function loadLabels() {
  if (!cachedLabelsModule) {
    cachedLabelsModule = await jiti.import(path.join(HERE, "labels.ts"));
  }
  cachedLabelsModule.resetLabelsState();
  return cachedLabelsModule;
}

// Trace/rows tests also get isolated state from a reusable instance instead
// of a fresh transpile; each loader calls the module's own reset hook.
const traceCache = new Map();
async function loadTrace(ext = "ts") {
  if (!traceCache.has(ext)) {
    traceCache.set(ext, await jiti.import(path.join(HERE, `trace.${ext}`)));
  }
  const mod = traceCache.get(ext);
  mod.resetTraceState?.();
  return mod;
}
const rowsCache = new Map();
async function loadRows(ext = "ts") {
  if (!rowsCache.has(ext)) {
    rowsCache.set(ext, await jiti.import(path.join(HERE, `rows.${ext}`)));
  }
  const mod = rowsCache.get(ext);
  mod.resetRowsState?.();
  return mod;
}

// Reset hook of the newest activation (each jiti import is its own module
// instance, so the registry under test is the one last activated).
let resetTrace = () => {};
let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`ok - ${name}`);
  else {
    failures++;
    console.error(`FAIL - ${name}${extra !== undefined ? `: ${extra}` : ""}`);
  }
}

// Rows are asserted with two themes (marker tags and real ANSI), so
// strip both before looking at the visible text.
// Layout/width assertions need REAL escape codes: visibleWidth strips ANSI
// but not the marker tags above, so measuring marker rows would be wrong.
const ansiTheme = {
  fg: (_color, text) => `\x1b[38;5;240m${text}\x1b[39m`,
  bg: (_color, text) => `\x1b[48;5;240m${text}\x1b[49m`,
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
  italic: (text) => `\x1b[3m${text}\x1b[23m`,
  style: (text, opts) => `\x1b[1m${opts?.fg ? "" : ""}${text}\x1b[22m`,
};

// SGR plus OSC (Pi marks message parts with OSC 133; rows can carry them).
const plainText = (line) => String(line)
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
  .replace(/\x1b\[[0-9;]*m/g, "")
  .replace(/<[^>]*>/g, "");
const isRow = (line) => /^[▏⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(plainText(line));

// Marker theme: visible styling assertions without ANSI.
const theme = {
  fg: (color, text) => `<${color}>${text}</>`,
  bg: (color, text) => `<bg:${color}>${text}</>`,
  bold: (text) => `<b>${text}</b>`,
  italic: (text) => `<i>${text}</i>`,
  style: (text, opts) => `<b${opts.fg ? `:${opts.fg}` : ""}>${text}</b>`,
};

function createMockPi() {
  const tools = new Map();
  const handlers = new Map();
  const commands = new Map();
  const pi = {
    tools,
    handlers,
    commands,
    registerTool: (tool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name, opts) => {
      commands.set(name, opts);
    },
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    _pad: 1,
    _hidden: true,
    getSettings: () => ({ outputPad: pi._pad, hideThinkingBlock: pi._hidden }),
  };
  return pi;
}

function callContext(overrides = {}) {
  // Each render test starts a fresh tool run (production runs are bounded
  // by message/turn events; the linear suite has none between tests).
  resetTrace();
  let invalidated = 0;
  const ctx = {
    args: {},
    toolCallId: "t1",
    invalidate: () => {
      invalidated++;
    },
    lastComponent: undefined,
    state: {},
    cwd: "/repo",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: false,
    ...overrides,
  };
  return { ctx, invalidated: () => invalidated };
}

function textResult(chars) {
  return { content: [{ type: "text", text: "x".repeat(chars) }], details: {} };
}

// Run-level header helper: a settled run rests closed (one `>` line);
// click the header to open the per-row view + footer. Closed runs render
// exactly one child (the header); open runs render rows + footer, so the
// click only fires when closed (repeat calls are safe no-ops).
function openRun(comp) {
  if (comp?.children?.length === 1) {
    comp.children[0]?.onMouse?.({ type: "click", button: "left" });
    // Pi renders the tree after an input event before the next one; the
    // trace now reuses its component, so commit the click explicitly.
    comp.render?.(100);
  }
  return comp;
}

/** Click the first row of an open run (child 0 is the header). */
function clickFirstRow(comp) {
  comp.children?.[1]?.onMouse?.({ type: "click", button: "left" });
  comp.render?.(100);
  return comp;
}

(async () => {
  const mod = await jiti.import(path.join(HERE, "index.ts"));
  resetTrace = mod.resetTraceState ?? resetTrace;
  const canonicalMod = mod;
  const resetAll = () => {
    try { canonicalMod.resetTraceState?.(); } catch {}
    try { canonicalMod.resetDetachState?.(); } catch {}
    try { canonicalMod.resetLabelsState?.(); } catch {}
    try { canonicalMod.resetWrapState?.(); } catch {}
    try { canonicalMod.resetRowsState?.(); } catch {}
    try { canonicalMod.captureWalkerTui?.({ children: [] }); } catch {}
  };
  const reuseIndex = async () => { resetAll(); return canonicalMod; };
  const factory = mod.default ?? mod;
  const pi = createMockPi();
  factory(pi);

  // 1. registers all eight built-in tools
  const builtins = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
  for (const name of builtins) {
    check(`registers ${name}`, pi.tools.has(name), [...pi.tools.keys()].join(","));
  }

  // 1b. self framing: no Box background, border, indent, or padding gaps
  for (const name of builtins) {
    check(`${name} self shell`, pi.tools.get(name).renderShell === "self", pi.tools.get(name).renderShell);
  }

  // 2. read collapsed call before result: header rests closed; open for rows.
  {
    const read = pi.tools.get("read");
    const { ctx } = callContext({ args: { path: "/path/to/file", offset: 10, limit: 11 } });
    openRun(read.renderCall(ctx.args, theme, ctx));
    const lines = read.renderCall(ctx.args, theme, ctx).render(80);
    check("read one line", lines.length === 3, JSON.stringify(lines));
    const line = lines[1];
    check("read starts at column 2", isRow(line), JSON.stringify(line));
    check("read tool bold", line.includes("<b:accent>read "), JSON.stringify(line));
    check("read dir dim", line.includes("<dim>/path/to/</>"), JSON.stringify(line));
    check("read base plain", line.includes("</>file") && !line.includes("<b>file"), JSON.stringify(line));
    check("read range dim", line.includes("<dim>:10-20</>") && !line.includes("<error>"), JSON.stringify(line));
    check("read no count yet", !line.includes("ch"), JSON.stringify(line));
  }

  // 3. read result stores count + invalidates; re-render shows right-aligned count
  {
    const read = pi.tools.get("read");
    const state = {};
    let invalidated = 0;
    const ctx = {
      ...callContext({ args: { path: "/path/to/file", offset: 10, limit: 11 }, state }).ctx,
      state,
      invalidate: () => {
        invalidated++;
      },
    };
    const out = read.renderResult(textResult(5300), { expanded: false, isPartial: false }, theme, ctx);
    check("read result collapsed empty", out.render(80).join("") === "", JSON.stringify(out.render(80)));
    check("read result stores count", state.count === 5300, JSON.stringify(state));
    await Promise.resolve();
    check("read result invalidates after the render pass", invalidated === 1, String(invalidated));
    openRun(read.renderCall(ctx.args, ansiTheme, { ...ctx, state }));
    const lines = read.renderCall(ctx.args, ansiTheme, { ...ctx, state }).render(100);
    check("read count shown", plainText(lines[1]).endsWith("5.3k"), JSON.stringify(plainText(lines[1])));
    check("read padded to width", plainText(lines[1]).length === 98, `${plainText(lines[1]).length}: ${JSON.stringify(plainText(lines[1]))}`);
  }

  // 4. read failure: tool name red bold
  {
    const read = pi.tools.get("read");
    const { ctx } = callContext({ args: { path: "/path/to/file" }, isError: true, state: { count: 12 } });
    openRun(read.renderCall(ctx.args, theme, ctx));
    const line = read.renderCall(ctx.args, theme, ctx).render(80)[1];
    check("read failure red bold", line.includes("<b:error>read </b>"), JSON.stringify(line));
  }

  // 5. bash collapsed call: prompt accent bold, command word bold
  {
    const bash = pi.tools.get("bash");
    const { ctx } = callContext({ args: { command: "timeout 25 ls some/dist" } });
    openRun(bash.renderCall(ctx.args, theme, ctx));
    const line = bash.renderCall(ctx.args, theme, ctx).render(100)[1];
    check("bash starts at column 2", isRow(line), JSON.stringify(line));
    check("bash prompt accent", line.includes("<b:accent>$</b> <b>timeout</b>"), JSON.stringify(line));
    check("bash command bold", line.includes("<b>timeout</b>") && !line.includes("<error>"), JSON.stringify(line));
  }

  // 5b. env assignments: only the variable name is highlighted
  {
    const bash = pi.tools.get("bash");
    const { ctx } = callContext({ args: { command: "PIN=/x ls /y" } });
    openRun(bash.renderCall(ctx.args, theme, ctx));
    const line = bash.renderCall(ctx.args, theme, ctx).render(80)[1];
    check("bash env name accent", line.includes("<b:accent>$</b> <b:accent>PIN</b><dim>=/x</>"), JSON.stringify(line));
    check("bash env value not accent", line.includes("=/x") && !line.includes("<b:accent>=/x"), JSON.stringify(line));
  }

  // 6. bash failure: `$ first` red bold
  {
    const bash = pi.tools.get("bash");
    const { ctx } = callContext({ args: { command: "timeout 25 ls some/dist" }, isError: true, state: { count: 100 } });
    openRun(bash.renderCall(ctx.args, theme, ctx));
    const line = bash.renderCall(ctx.args, theme, ctx).render(100)[1];
    check("bash failure red bold", line.includes("<b:error>$</b> <b>timeout</b>"), JSON.stringify(line));
  }

  // 7. Live rest stays collapsed (header with wheel); clicks open rows, then stock.
  {
    const read = pi.tools.get("read");
    const args = { path: "/path/to/file", offset: 10, limit: 11 };
    const { ctx } = callContext({ args, expanded: true, isPartial: true });
    const rest = read.renderCall(args, theme, ctx).render(80);
    check("live rest stays collapsed", rest.length === 1 && /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(rest[0]), JSON.stringify(rest));
    openRun(read.renderCall(args, theme, ctx));
    const open = read.renderCall(args, theme, ctx).render(80);
    check("open shows row+footer", open.length === 3, JSON.stringify(open));
    clickFirstRow(read.renderCall(args, theme, ctx));
    const lines = read.renderCall(args, theme, ctx).render(80);
    check("opened call boxed", lines.length > 3, `${lines.length}`);
    check("opened call pending bg", lines[1].includes("toolPendingBg"), JSON.stringify(lines[1]));
    check("opened call keeps content", lines.some((l) => l.includes("/path/to/file")), JSON.stringify(lines).slice(0, 200));
    const { ctx: doneCtx } = callContext({ args, expanded: true, isPartial: false });
    openRun(read.renderCall(args, theme, doneCtx));
    clickFirstRow(read.renderCall(args, theme, doneCtx));
    const doneLines = read.renderCall(args, theme, doneCtx).render(80);
    check("opened call success bg", doneLines[1].includes("toolSuccessBg"), JSON.stringify(doneLines[1]));
  }

  // 7b. expanded result is boxed too; edit (self-shell stock) stays bare.
  // Pi always runs call before result in one pass and shows the call-slot
  // component, so drive both and read the box from the call slot.
  {
    const read = pi.tools.get("read");
    const state = {};
    const args = { path: "/path/to/file" };
    const { ctx } = callContext({ args, expanded: true, state });
    read.renderCall(args, theme, { ...ctx, state });
    read.renderResult(textResult(5300), { expanded: true, isPartial: false }, theme, { ...ctx, state });
    openRun(read.renderCall(args, theme, { ...ctx, state }));
    clickFirstRow(read.renderCall(args, theme, { ...ctx, state }));
    const lines = read.renderCall(args, theme, { ...ctx, state }).render(80);
    check("opened result boxed", lines.length > 3 && lines[1].includes("toolSuccessBg"), JSON.stringify(lines[1]));
    const edit = pi.tools.get("edit");
    const { ctx: ectx } = callContext({ args: { path: "/f", edits: [{ oldText: "a", newText: "b" }] }, expanded: true });
    openRun(edit.renderCall(ectx.args, theme, ectx));
    clickFirstRow(edit.renderCall(ectx.args, theme, ectx));
    const elines = edit.renderCall(ectx.args, theme, ectx).render(80);
    check("edit opened stays bare", !elines.some((l) => l.includes("toolSuccessBg")), JSON.stringify(elines).slice(0, 160));
  }

  // 7c. expanded is one continuous box, stable across updates (no reuse poisoning)
  {
    resetTrace();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const tui = await jiti.import("@earendil-works/pi-tui");
    agent.initTheme("light");
    const themeMod = await jiti.import(
      path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"),
    );
    const realTheme = themeMod.loadThemeFromPath(
      path.join(PI, "dist", "modes", "interactive", "theme", "light.json"),
      "truecolor",
    );
    const mkcomp = (def) => {
      const c = new agent.ToolExecutionComponent(
        "bash",
        "t1",
        { command: "echo hi" },
        { showImages: true, imageWidthCells: 60 },
        def,
        { requestRender() {} },
        "/repo",
      );
      c.setExpanded(true);
      c.markExecutionStarted();
      c.setArgsComplete();
      return c;
    };
    const wrapped = mkcomp(pi.tools.get("bash"));
    const stock = mkcomp(agent.createBashToolDefinition("/repo"));
    wrapped.updateResult({ content: [{ type: "text", text: "hi" }], details: {} }, false);
    stock.updateResult({ content: [{ type: "text", text: "hi" }], details: {} }, false);
    // Pi-expanded rest is the run header (settled); open it to reach rows.
    const beforeClick = wrapped.render(100);
    check("wrapped rest is header", beforeClick.length === 2 && beforeClick[1].includes("▸"), JSON.stringify(beforeClick));
    wrapped.callRendererComponent.children[0].onMouse({ type: "click", button: "left" });
    wrapped.invalidate();
    const openedRun = wrapped.render(100);
    check("run opens to row+footer", openedRun.length === 4, JSON.stringify(openedRun));
    wrapped.callRendererComponent.children[1].onMouse({ type: "click", button: "left" });
    wrapped.invalidate();
    const wlines = wrapped.render(100);
    const slines = stock.render(100);
    // The open run keeps its top header and Collapse footer; the stock cell
    // between them is byte-identical.
    check("expanded single box", wlines.length === slines.length + 2, `${wlines.length} vs ${slines.length}`);
    check("expanded box aligned", JSON.stringify(wlines.slice(2, 2 + slines.length - 1)) === JSON.stringify(slines.slice(1)), "wrapped differs from stock");
    // second update pass: stock reuse chain must survive (no fallback)
    wrapped.updateResult({ content: [{ type: "text", text: "hi\nbye" }], details: {} }, false);
    const wlines2 = wrapped.render(100);
    const flat = wlines2.map((l) => tui.stripTerminalSequences(l)).join("\n");
    check("expanded update keeps chrome", wlines2.some((l) => l.includes("48;2")) && flat.includes("$ echo hi"), flat.slice(0, 200));
  }

  // 8. the hidden thinking label is Pi's own: the extension never sets it,
  // so every collapsed row shows the stock "Thinking..." default.
  {
    const calls = [];
    const ui = { setHiddenThinkingLabel: (value) => { calls.push(value); } };
    const handlers = pi.handlers.get("message_end") ?? [];
    for (const h of handlers) {
      await h({ message: { role: "assistant", content: [{ type: "thinking", thinking: "a".repeat(1500) }] } }, { hasUI: true, ui });
    }
    const shandlers = pi.handlers.get("session_start") ?? [];
    for (const h of shandlers) {
      await h({}, { hasUI: true, ui, sessionManager: { getEntries: () => [
        { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "old" }] } },
      ] } });
    }
    check("label never set", calls.length === 0, JSON.stringify(calls));
  }

  // 8a. long commands are not pre-truncated: only the row width cuts
  {
    const bash = pi.tools.get("bash");
    const cmd = `run ${"x".repeat(100)} end`;
    const { ctx } = callContext({ args: { command: cmd }, state: { count: 10 } });
    openRun(bash.renderCall(ctx.args, theme, ctx));
    const line = bash.renderCall(ctx.args, theme, ctx).render(200)[1];
    check("bash long kept", line.includes("end"), JSON.stringify(line).slice(-80));
    check("bash long no early ellipsis", !line.includes("…"), JSON.stringify(line).slice(-80));
  }

  // 8a2. narrow rows truncate in the middle: head and tail survive
  {
    const bash = pi.tools.get("bash");
    const cmd = `run ${"x".repeat(100)} end`;
    const { ctx } = callContext({ args: { command: cmd }, state: { count: 10 } });
    openRun(bash.renderCall(ctx.args, ansiTheme, ctx));
    const line = bash.renderCall(ctx.args, ansiTheme, ctx).render(50)[1];
    check("row middle keeps head", plainText(line).includes("$ ru"), JSON.stringify(plainText(line)));
    check("row middle keeps tail", line.includes("end"), JSON.stringify(line).slice(-60));
    check("row middle cuts middle", line.includes("…"), JSON.stringify(line));
  }

  // 8b. partial (streaming) results stay collapsed too
  {
    const bash = pi.tools.get("bash");
    const state = {};
    const { ctx } = callContext({ args: { command: "timeout 25 ls some/dist" }, state });
    const out = bash.renderResult(textResult(50), { expanded: false, isPartial: true }, theme, ctx);
    check("partial collapsed empty", out.render(80).join("") === "", JSON.stringify(out.render(80)));
    check("partial stores count", state.count === 50, JSON.stringify(state));
  }

  // 8c. /collapse reports the loaded revision and last thinking label
  {
    check("collapse command registered", pi.commands.has("collapse"), [...pi.commands.keys()].join(","));
    const fresh = createMockPi();
    factory(fresh);
    const notes = [];
    await fresh.commands.get("collapse").handler("", { ui: { notify: (msg) => notes.push(msg) } });
    check("collapse reports revision", notes.join("").includes("collapse r"), JSON.stringify(notes));
    check("collapse reports default label", notes.join("").includes("default"), JSON.stringify(notes));
    check("collapse reports stock label", notes.join("").includes("Pi stock"), JSON.stringify(notes));
    const notes2 = [];
    await pi.commands.get("collapse").handler("", { ui: { notify: (msg) => notes2.push(msg) } });
    check("collapse reports compact mode", notes2.join("").includes("compact rows"), JSON.stringify(notes2));
    check("collapse reports breathe", notes2.join("").includes("breathe:"), JSON.stringify(notes2));
    const indexMod = await reuseIndex();
    check("breathe matches Pi Loader cadence (80ms)", indexMod.BREATHE_MS === 80, String(indexMod.BREATHE_MS));
  }

  // 8d2. thinking visible restores stock tool sections (same chrome as expanded)
  {
    pi._hidden = false;
    try {
      const read = pi.tools.get("read");
      const args = { path: "/path/to/file", offset: 10, limit: 11 };
      const { ctx } = callContext({ args });
      const lines = read.renderCall(args, theme, ctx).render(80);
      check("visible call stock chrome", lines.length > 2 && lines[0].includes("toolSuccessBg"), JSON.stringify(lines[0]));
      check("visible call keeps content", lines.some((l) => l.includes("/path/to/file")), JSON.stringify(lines).slice(0, 200));
      check("visible call not collapsed", !lines.some((l) => l.includes("5.3k")), JSON.stringify(lines).slice(0, 200));
      const state = {};
      const { ctx: rctx } = callContext({ args, state });
      const out = read.renderResult(textResult(5300), { expanded: false, isPartial: false }, theme, { ...rctx, state });
      const rlines = out.render(80);
      check("visible result matches stock (empty when settled)", rlines.join("") === "", JSON.stringify(rlines));
      const notes = [];
      await pi.commands.get("collapse").handler("", { ui: { notify: (msg) => notes.push(msg) } });
      check("collapse reports stock mode", notes.join("").includes("stock sections"), JSON.stringify(notes));
    } finally {
      pi._hidden = true;
    }
  }

  // 8e. outputPad 0 widens the row fill
  {
    pi._pad = 0;
    try {
      const read = pi.tools.get("read");
      const state = { count: 100 };
      const { ctx: rctx } = callContext({ args: { path: "/path/to/file" }, state });
      openRun(read.renderCall(rctx.args, ansiTheme, { ...rctx, state }));
      const rows = read.renderCall(rctx.args, ansiTheme, { ...rctx, state }).render(80);
      // Marker theme adds literal tag characters: measure what the terminal sees.
      const visible = plainText(rows[1]);
      check("pad 0 row fills width", visible.length === 79, `${visible.length}: ${JSON.stringify(visible)}`);
    } finally {
      pi._pad = 1;
    }
  }

  // 8e2. ls / grep / find / powershell rows
  {
    const ls = pi.tools.get("ls");
    const { ctx: lsCtx } = callContext({ args: { path: "/some/dir" }, state: { count: 300 } });
    openRun(ls.renderCall(lsCtx.args, theme, lsCtx));
    const lsLine = ls.renderCall(lsCtx.args, theme, lsCtx).render(100)[1];
    check("ls row", lsLine.includes("<b:accent>ls </b>") && lsLine.includes("<dim>/some/dir</>"), JSON.stringify(lsLine));
    const grep = pi.tools.get("grep");
    const { ctx: grepCtx } = callContext({ args: { pattern: "foo.*", path: "/a" }, state: { count: 300 } });
    openRun(grep.renderCall(grepCtx.args, theme, grepCtx));
    const grepLine = grep.renderCall(grepCtx.args, theme, grepCtx).render(100)[1];
    check(
      "grep row",
      grepLine.includes("<b:accent>grep </b>") && grepLine.includes("foo.*") && !grepLine.includes("<b>foo") && grepLine.includes("<dim>/a</>"),
      JSON.stringify(grepLine),
    );
    const find = pi.tools.get("find");
    const { ctx: findCtx } = callContext({ args: { pattern: "*.ts" }, state: { count: 300 } });
    openRun(find.renderCall(findCtx.args, theme, findCtx));
    const findLine = find.renderCall(findCtx.args, theme, findCtx).render(100)[1];
    check("find row", findLine.includes("<b:accent>find </b>") && findLine.includes("*.ts") && !findLine.includes("<b>*.ts"), JSON.stringify(findLine));
    const ps = pi.tools.get("powershell");
    const { ctx: psCtx } = callContext({ args: { command: "Get-ChildItem" }, state: { count: 300 } });
    openRun(ps.renderCall(psCtx.args, theme, psCtx));
    const psLine = ps.renderCall(psCtx.args, theme, psCtx).render(100)[1];
    check("powershell row", psLine.includes("<b:accent>PS></b> <b>Get-ChildItem</b>"), JSON.stringify(psLine));
  }

  // 9. message_end reconciles per-row labels but never the global setter
  {
    let globalCalls = 0;
    const ui = { setHiddenThinkingLabel: () => { globalCalls++; } };
    const handlers = pi.handlers.get("message_end") ?? [];
    check("message_end subscribed", handlers.length === 1, String(handlers.length));
    await handlers[0]({ message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }, { hasUI: true, ui });
    check("global setter untouched", globalCalls === 0, String(globalCalls));
  }

  // 10. real ANSI: padding/truncation measured by visible width
  {
    const ansiTheme = {
      fg: (color, text) => `\x1b[31m${text}\x1b[0m`,
      bold: (text) => `\x1b[1m${text}\x1b[22m`,
      italic: (text) => text,
      style: (text, opts) =>
        `${opts.fg ? "\x1b[31m" : ""}${opts.bold ? "\x1b[1m" : ""}${text}\x1b[22m${opts.fg ? "\x1b[39m" : ""}`,
    };
    const tui = await jiti.import("@earendil-works/pi-tui");
    const read = pi.tools.get("read");
    const { ctx } = callContext({
      args: { path: "/very/long/path/that/keeps/going/on/and/on/file.txt" },
      state: { count: 5300 },
    });
    const lines = (() => { openRun(read.renderCall(ctx.args, ansiTheme, ctx)); return read.renderCall(ctx.args, ansiTheme, ctx).render(60); })();
    check("ansi one line", lines.length === 3, JSON.stringify(lines));
    check("ansi padded to width", tui.visibleWidth(lines[1]) === 58, `${tui.visibleWidth(lines[1])}: ${JSON.stringify(lines[1])}`);
    check("ansi keeps count", lines[1].endsWith("\x1b[31m5.3k\x1b[0m"), JSON.stringify(lines[1]).slice(-40));
  }

  // 12. visibility toggle pokes settled rows into the other mode
  {
    factory(pi); // reclaim slots with the primary mock (8c used a fresh one)
    resetTrace();
    await pi.handlers.get("session_start")[0](
      {},
      { hasUI: true, ui: { setHiddenThinkingLabel() {} }, sessionManager: { getEntries: () => [] } },
    );
    const poll = globalThis.__collapsePollTick;
    check("poll slot installed", !!poll?.tick && !!poll?.timer, typeof poll);
    const read = pi.tools.get("read");
    const args = { path: "/path/to/file" };
    let calls = 0;
    const state = {};
    const ctx = {
      args, toolCallId: "t", invalidate: () => { calls++; }, lastComponent: undefined,
      state, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    };
    pi._hidden = true;
    await poll.tick(); // baseline records without poking
    read.renderCall(args, theme, ctx); // registers + collapsed row
    await poll.tick();
    check("steady no poke", calls === 0, String(calls));
    pi._hidden = false;
    await poll.tick();
    check("toggle pokes", calls === 1, String(calls));
    const lines = read.renderCall(args, theme, ctx).render(80);
    check("poked row goes stock", lines.length > 2 && lines[0].includes("toolSuccessBg"), JSON.stringify(lines[0]));
    await pi.handlers.get("session_start")[0](
      {},
      { hasUI: true, ui: { setHiddenThinkingLabel() {} }, sessionManager: { getEntries: () => [] } },
    );
    pi._hidden = true;
    await poll.tick();
    check("cleared registry stays quiet", calls === 1, String(calls));
  }


  // 13. adjacent same-turn tools share one trace component (no gaps between)
  {
    const read = pi.tools.get("read");
    const bash = pi.tools.get("bash");
    const readState = {};
    const { ctx: rctx } = callContext({ args: { path: "/path/to/file" }, state: readState });
    const bashState = {};
    const bctx = { ...rctx, args: { command: "echo hi" }, state: bashState, toolCallId: "t-bash" };
    read.renderCall(rctx.args, theme, { ...rctx, state: readState });
    const hidden = bash.renderCall(bctx.args, theme, bctx).render(80);
    openRun(read.renderCall(rctx.args, theme, { ...rctx, state: readState }));
    const trace = read.renderCall(rctx.args, theme, { ...rctx, state: readState }).render(80);
    check("trace has both rows", trace.length === 4, JSON.stringify(trace));
    check("trace keeps read row", trace[1].includes("file"), JSON.stringify(trace[1]));
    check("trace keeps bash row", trace[2].includes("echo"), JSON.stringify(trace[2]));
    check("trace has collapse footer", trace[3].includes("Collapse"), JSON.stringify(trace[3]));
    // Run-level header: settled multi-row runs rest closed. Unique ids so
    // this probe never disturbs the outer test's run.
    {
      await pi.handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
      const mkHdr = (id, args) => ({
        args, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false,
      });
      read.renderCall({ path: "/ha" }, theme, mkHdr("t-hdr1", { path: "/ha" }));
      // Same-turn second tool joins the run: need a message boundary that
      // does NOT split (tool-only turns merge), so render directly.
      pi.tools.get("bash").renderCall({ command: "echo hdr" }, theme, mkHdr("t-hdr2", { command: "echo hdr" }));
      const hdrComp = () => read.renderCall({ path: "/ha" }, theme, mkHdr("t-hdr1", { path: "/ha" }));
      const header = hdrComp().render(90);
      check("run rests as header", header.length === 1 && header[0].includes("▸") && header[0].includes("1 read"), JSON.stringify(header));
      check("collapsed header uses thinking text style",
        header[0].includes("<i>") && header[0].includes("thinkingText"), JSON.stringify(header[0]));
      openRun(hdrComp());
      const openedHdr = hdrComp().render(90);
      check("header click opens rows+footer", openedHdr.length === 4 && openedHdr[3].includes("Collapse"), JSON.stringify(openedHdr));
      check("open run keeps a top header", openedHdr[0].includes("▾") && openedHdr[0].includes("1 read"), JSON.stringify(openedHdr[0]));
      check("footer points back up", plainText(openedHdr[3]).startsWith("▴"), JSON.stringify(openedHdr[3]));
      check("footer copy is grey italic like the header",
        openedHdr[3].includes("<i>") && openedHdr[3].includes("thinkingText"),
        JSON.stringify(openedHdr[3]));
      hdrComp().children[3].onMouse({ type: "click", button: "left" });
      const closed = hdrComp().render(90);
      check("footer click closes to header", closed.length === 1 && closed[0].includes("▸"), JSON.stringify(closed));
      // Singleton runs also rest as a header (`>1 read`).
      await pi.handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
      const soloComp = () => read.renderCall({ path: "/solo-hdr" }, theme, mkHdr("t-hdr-solo", { path: "/solo-hdr" }));
      const soloHdr = soloComp().render(90);
      check("singleton rests as header", soloHdr.length === 1 && soloHdr[0].includes("▸") && soloHdr[0].includes("1 read"), JSON.stringify(soloHdr));
      openRun(soloComp());
      const soloOpen = soloComp().render(90);
      check("singleton opens to row+footer", soloOpen.length === 3 && soloOpen[2].includes("Collapse") && plainText(soloOpen[2]).startsWith("▴"), JSON.stringify(soloOpen));
      await pi.handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
    }
    check("non-owner renders nothing", hidden.join("") === "", JSON.stringify(hidden));
    check("trace itself has no blanks", !trace.some((l) => l.trim() === ""), JSON.stringify(trace));
    // result counts flow into the shared trace via the owner
    const st = { ...bctx, state: bashState };
    bash.renderResult(textResult(5300), { expanded: false, isPartial: false }, theme, st);
    const trace2 = read.renderCall(rctx.args, theme, { ...rctx, state: readState }).render(80);
    check("trace shows shared counts", trace2[2].includes("5.3k"), JSON.stringify(trace2[2]));
  }

  // 13b. a user message splits runs; clicking a row opens just that row
  {
    const read = pi.tools.get("read");
    const bash = pi.tools.get("bash");
    const { ctx: actx } = callContext({ args: { path: "/a" }, state: {} });
    const a1 = read.renderCall(actx.args, theme, actx).render(80);
    check("first run renders", a1.length === 1, JSON.stringify(a1));
    await pi.handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
    const { ctx: bctx } = callContext({ args: { command: "echo hi" }, state: {} });
    const b1comp = () => bash.renderCall(bctx.args, theme, { ...bctx, toolCallId: "t-b2" });
    openRun(b1comp());
    const b1 = b1comp().render(80);
    check("user turn renders alone", b1.length === 3 && b1[1].includes("echo"), JSON.stringify(b1));
    // click the bash row inside the read-owned trace from test 13's run? fresh run:
    resetTrace();
    const { ctx: rctx } = callContext({ args: { path: "/p" }, state: {} });
    read.renderCall(rctx.args, theme, rctx);
    const bState = {};
    bash.renderCall({ command: "ls" }, theme, { ...rctx, args: { command: "ls" }, state: bState, toolCallId: "t-click" });
    openRun(read.renderCall(rctx.args, theme, rctx));
    const traceComp = read.renderCall(rctx.args, theme, rctx);
    const row2 = traceComp.children[2];
    check("row region clickable", !!row2?.onMouse, typeof row2?.onMouse);
    const res = row2.onMouse({ type: "click", button: "left" });
    check("click handled", !!res?.handled, JSON.stringify(res));
    const opened = read.renderCall(rctx.args, theme, rctx).render(80);
    check("clicked row shows stock cell", opened.some((l) => l.includes("toolSuccessBg")), JSON.stringify(opened[0]));
    check("sibling stays collapsed", opened.some((l) => isRow(l) && l.includes("read") && !l.includes("toolSuccessBg")), JSON.stringify(opened).slice(0, 200));
  }

  // 13c. Pi-expanded at rest still shows one-line rows in one trace
  {
    resetTrace();
    const read = pi.tools.get("read");
    const bash = pi.tools.get("bash");
    const { ctx: rctx } = callContext({ args: { path: "/p" }, state: {}, expanded: true });
    read.renderCall(rctx.args, theme, rctx);
    bash.renderCall({ command: "ls" }, theme, { ...rctx, args: { command: "ls" }, state: {}, toolCallId: "t-all", expanded: true });
    const lines = read.renderCall(rctx.args, theme, rctx).render(100);
    check("pi-expand run rests as header", lines.length === 1 && lines[0].includes("read"), JSON.stringify(lines));
    openRun(read.renderCall(rctx.args, theme, rctx));
    const openLines = read.renderCall(rctx.args, theme, rctx).render(100);
    check("pi-expand rows stay one-line", openLines.length === 4, JSON.stringify(openLines));
    check("pi-expand rows unboxed", !openLines.some((l) => l.includes("toolSuccessBg")), JSON.stringify(openLines[0]));
    check("pi-expand keeps both", openLines[1].includes("read") && openLines[2].includes("ls"), JSON.stringify(openLines).slice(0, 200));
  }

  // 13d. foreign tools split runs
  {
    resetTrace();
    const read = pi.tools.get("read");
    const ls = pi.tools.get("ls");
    const { ctx: actx } = callContext({ args: { path: "/a" }, state: {} });
    read.renderCall(actx.args, theme, actx);
    await pi.handlers.get("tool_execution_start")[0]({ toolName: "custom-thing", toolCallId: "x1", args: {} }, {});
    const { ctx: bctx } = callContext({ args: { path: "/b" }, state: {} });
    const aloneComp = () => ls.renderCall(bctx.args, theme, { ...bctx, toolCallId: "t-after-foreign" });
    openRun(aloneComp());
    const alone = aloneComp().render(80);
    check("foreign tool splits run", alone.length === 3 && alone[1].includes("/b"), JSON.stringify(alone));
  }

  // 14. cross-turn merging: no line gaps between tool rows in consecutive turns
  // (Requires importing the module fresh for each scenario: trace state is
  // module-global, and these tests drive renderCall directly without events.)
    const mod2 = await reuseIndex();
    resetTrace = mod2.resetTraceState ?? resetTrace;
    const factory2 = mod2.default ?? mod2;
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    agent.initTheme("light");
    const tools = new Map();
    const handlers = new Map();
    const pi2 = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => {
        if (!handlers.has(e)) handlers.set(e, []);
        handlers.get(e).push(h);
      },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
      _hidden: true,
    };
    factory2(pi2);
    resetTrace();

    const bash = tools.get("bash");
    const render = (id, cmd, extra = {}) => {
      const ctx = {
        args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false, ...extra,
      };
      return bash.renderCall(ctx.args, theme, ctx);
    };

    // 14a. two turns that each contain only tool calls merge into one run
    render("x1", "echo one");
    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    render("x2", "echo two");
    openRun(render("x1", "echo one"));
    const merged = render("x1", "echo one").render(90);
    check("cross-turn tool-only rows merge", merged.length === 4, JSON.stringify(merged));
    check("merged keeps both rows", merged[1].includes("one") && merged[2].includes("two"), JSON.stringify(merged));

    // 14a2. consecutive think→tool messages merge: hidden thinking is not
    // a breakpoint, so adjacent headers can never happen without prose.
    resetTrace();
    const thinkTool = async (id, cmd, thought) => {
      await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
      await handlers.get("message_update")[0]({ message: { role: "assistant", content: [
        { type: "thinking", thinking: thought },
        { type: "toolCall", name: "bash", id, arguments: { command: cmd } },
      ] } }, {});
      render(id, cmd);
    };
    await thinkTool("q1", "echo one", "t1");
    await thinkTool("q2", "echo two", "t2");
    await thinkTool("q3", "echo three", "t3");
    openRun(render("q1", "echo one"));
    const consecutive = render("q1", "echo one").render(90);
    check("think-tool turns merge into one block", consecutive.length === 5, JSON.stringify(consecutive));
    check("merged block keeps all three", consecutive[1].includes("one") && consecutive[2].includes("two") && consecutive[3].includes("three"), JSON.stringify(consecutive));

    // 14b. visible text between turns still splits the run
    resetTrace();
    render("y1", "echo one");
    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    await handlers.get("message_update")[0](
      { message: { role: "assistant", content: [{ type: "text", text: "now some prose" }] } },
      {},
    );
    const splitComp = () => render("y2", "echo two");
    openRun(splitComp());
    const split = splitComp().render(90);
    check("visible text splits runs", split.length === 3 && split[1].includes("two"), JSON.stringify(split));

    // 14c. a leading-content turn (text before its tool call) also splits
    resetTrace();
    render("z1", "echo one");
    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    await handlers.get("message_update")[0](
      { message: { role: "assistant", content: [
        { type: "text", text: "leading prose" },
        { type: "toolCall", name: "bash", id: "z2", arguments: { command: "echo two" } },
      ] } },
      {},
    );
    const leadComp = () => render("z2", "echo two");
    openRun(leadComp());
    const lead = leadComp().render(90);
    check("leading content splits runs", lead.length === 3 && lead[1].includes("two"), JSON.stringify(lead));

    // 14d. empty/whitespace-only thinking is not visible content
    resetTrace();
    render("w1", "echo one");
    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    await handlers.get("message_update")[0](
      { message: { role: "assistant", content: [{ type: "thinking", thinking: "   " }] } },
      {},
    );
    render("w2", "echo two");
    openRun(render("w1", "echo one"));
    const emptyThinking = render("w1", "echo one").render(90);
    check("empty thinking still merges", emptyThinking.length === 4, JSON.stringify(emptyThinking));


  // 14c. history rebuild must not stack past tools into one row (teleport)
  {
    // Fresh activation: renders before session_start are the history pass.
    const tools = new Map();
    const handlers = new Map();
    const pi3 = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    // Fresh module = fresh activation state (history phase armed), like a start.
    const mod3 = await reuseIndex();
    resetTrace = mod3.resetTraceState ?? resetTrace;
    (mod3.default ?? mod3)(pi3);
    try { mod3.armHistoryPhase?.("test-history"); } catch {}
    const hist = tools.get("bash");
    const ctxFor = (id, cmd) => ({
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    const h1 = hist.renderCall({ command: "echo past1" }, theme, ctxFor("past1", "echo past1"));
    const h2 = hist.renderCall({ command: "echo past2" }, theme, ctxFor("past2", "echo past2"));
    check("history rows stay separate", h1.render(90).length === 1 && h2.render(90).length === 1, `${h1.render(90).length}/${h2.render(90).length}`);
    openRun(h2);
    check("history row keeps its own text", hist.renderCall({ command: "echo past2" }, theme, ctxFor("past2", "echo past2")).render(90)[1].includes("past2"), JSON.stringify(hist.renderCall({ command: "echo past2" }, theme, ctxFor("past2", "echo past2")).render(90)));
    // After session_start, live tools merge again.
    await handlers.get("session_start")[0](
      {},
      { hasUI: false, sessionManager: { getEntries: () => [] } },
    );
    const l1 = hist.renderCall({ command: "echo live1" }, theme, ctxFor("live1", "echo live1"));
    const l2 = hist.renderCall({ command: "echo live2" }, theme, ctxFor("live2", "echo live2"));
    // The owner rebuilds on its next render pass (the poke path in production).
    const l1b = hist.renderCall({ command: "echo live1" }, theme, ctxFor("live1", "echo live1"));
    openRun(l1b);
    const l1open = hist.renderCall({ command: "echo live1" }, theme, ctxFor("live1", "echo live1"));
    check("live rows merge after start", l1open.render(90).length === 4, `${l1open.render(90).length}`);
    check("merged row keeps order", l1open.render(90)[1].includes("live1") && l1open.render(90)[2].includes("live2"), JSON.stringify(l1open.render(90)));
    check("non-owner after merge renders empty", l2.render(90).length === 0, `${l2.render(90).length}`);
  }

  // 15. click-depth spec: rest is always a one-liner; a click opens the
  // stock cell at the CURRENT Pi expansion depth.
  //   Pi collapsed -> click shows the stock collapsed cell
  //   Pi expanded  -> click shows the stock expanded cell
  {
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    agent.initTheme("light");
    const themeMod = await jiti.import(
      path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"),
    );
    const realTheme = themeMod.loadThemeFromPath(
      path.join(PI, "dist", "modes", "interactive", "theme", "light.json"),
      "truecolor",
    );
    const fresh = async () => {
      const mod = await reuseIndex();
      const tools = new Map();
      const handlers = new Map();
      const piX = {
        registerTool: (t) => tools.set(t.name, t),
        registerCommand: () => {},
        on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
        getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
      };
      resetTrace = mod.resetTraceState ?? resetTrace;
      (mod.default ?? mod)(piX);
      await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
      return tools.get("read");
    };
    // A read result with enough lines that collapsed and expanded differ.
    const body = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = { content: [{ type: "text", text: body }], details: {} };
    const args = { path: "/repo/notes.txt" };
    const base = {
      args, invalidate: () => {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, showImages: true,
      isError: false,
    };
    const stockLines = (expanded) => {
      const c = new agent.ToolExecutionComponent(
        "read", "stock1", args, { showImages: true, imageWidthCells: 60 },
        agent.createReadToolDefinition("/repo"), { requestRender() {} }, "/repo",
      );
      c.setExpanded(expanded);
      c.markExecutionStarted();
      c.setArgsComplete();
      c.updateResult(result, false);
      return c.render(100).slice(1); // drop the leading "" Pi adds per component
    };

    // 15a. Pi collapsed: rest is one line; click == stock collapsed cell
    const read = await fresh();
    const ctxA = { ...base, toolCallId: "d1", expanded: false };
    read.renderCall(args, realTheme, ctxA);
    read.renderResult(result, { expanded: false, isPartial: false }, realTheme, { ...ctxA, lastComponent: undefined });
    const rest = read.renderCall(args, realTheme, ctxA).render(100);
    check("depth0 rest is header", rest.length === 1 && rest[0].includes("▸"), JSON.stringify(rest));
    openRun(read.renderCall(args, realTheme, ctxA));
    const rowA = read.renderCall(args, realTheme, ctxA).children[1];
    rowA.onMouse({ type: "click", button: "left" });
    const openedA = read.renderCall(args, realTheme, ctxA).render(100);
    const stA = stockLines(false);
    check("collapsed click matches stock collapsed", JSON.stringify(openedA.slice(1, 1 + stA.length)) === JSON.stringify(stA), JSON.stringify(openedA[2] ?? openedA[0]) + " VS " + JSON.stringify(stA[1] ?? stA[0]));
    check("collapsed click hides full body", !openedA.join("").includes("line 14"), JSON.stringify(openedA).slice(0, 160));

    // 15b. Pi expanded: rest is STILL one line; click == stock expanded cell
    const readB = await fresh();
    const ctxB = { ...base, toolCallId: "d2", expanded: true };
    readB.renderCall(args, realTheme, ctxB);
    readB.renderResult(result, { expanded: true, isPartial: false }, realTheme, { ...ctxB, lastComponent: undefined });
    const restB = readB.renderCall(args, realTheme, ctxB).render(100);
    check("expanded rest is header", restB.length === 1 && restB[0].includes("▸"), JSON.stringify(restB));
    openRun(readB.renderCall(args, realTheme, ctxB));
    const rowB = readB.renderCall(args, realTheme, ctxB).children[1];
    rowB.onMouse({ type: "click", button: "left" });
    const openedB = readB.renderCall(args, realTheme, ctxB).render(100);
    const stB = stockLines(true);
    const firstDiff = openedB.slice(1, 1 + stB.length).findIndex((l, i) => l !== stB[i]);
    check("expanded click matches stock expanded", JSON.stringify(openedB.slice(1, 1 + stB.length)) === JSON.stringify(stB), `line ${firstDiff}: ${JSON.stringify(openedB[1 + firstDiff])} VS ${JSON.stringify(stB[firstDiff])}`);
    check("expanded click shows full body", openedB.join("").includes("line 14"), JSON.stringify(openedB).slice(0, 160));

    // 15c. clicking again closes the row back to the open run view.
    const rowClose = readB.renderCall(args, realTheme, ctxB).children[1];
    rowClose.onMouse({ type: "click", button: "left" });
    const closed = readB.renderCall(args, realTheme, ctxB).render(100);
    check("second click returns to rows", closed.length === 3 && closed[2].includes("Collapse"), JSON.stringify(closed));
  }

  // 16. /collapse reports WHY runs split (live diagnostics)
  {
    resetTrace();
    const report = [];
    const ctx = { hasUI: true, ui: { notify: (m) => report.push(m) } };
    await pi.commands.get("collapse").handler("", ctx);
    check("collapse reports boundaries", /boundar/i.test(report.at(-1) ?? ""), report.at(-1));
    // A turn with leading prose must record that reason.
    await pi.handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    await pi.handlers.get("message_update")[0](
      { message: { role: "assistant", content: [{ type: "text", text: "prose" }] } },
      {},
    );
    await pi.commands.get("collapse").handler("", ctx);
    check("boundary reason recorded", /leading-content/.test(report.at(-1) ?? ""), report.at(-1));
  }

  // 16b. /collapse reports the newest run's row count (gap forensics)
  {
    resetTrace();
    const read = pi.tools.get("read");
    const bash = pi.tools.get("bash");
    const { ctx } = callContext({ args: { path: "/a" }, state: {} });
    read.renderCall(ctx.args, theme, ctx);
    bash.renderCall({ command: "ls" }, theme, { ...ctx, args: { command: "ls" }, state: {}, toolCallId: "t-sum" });
    const report = [];
    await pi.commands.get("collapse").handler("", { hasUI: true, ui: { notify: (m) => report.push(m) } });
    check("collapse reports run size", /newest run #\d+ has 2 row/.test(report.at(-1) ?? ""), report.at(-1));
  }

  // 17. toolResult messages arrive as message_start too and must NOT split
  {
    resetTrace();
    const bash = pi.tools.get("bash");
    const mk = (id, cmd) => {
      const ctx = {
        args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false,
      };
      return bash.renderCall(ctx.args, theme, ctx);
    };
    // Start a run on THIS activation's registry (the global reset slot now
    // belongs to a later activation, so bump via a user turn instead).
    await pi.handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
    mk("tr1", "echo one");
    await pi.handlers.get("message_start")[0]({ message: { role: "toolResult", content: [] } }, {});
    mk("tr2", "echo two");
    openRun(mk("tr1", "echo one"));
    const merged = mk("tr1", "echo one").render(90);
    check("toolResult does not split", merged.length === 4, JSON.stringify(merged));
    // A real user turn still splits.
    await pi.handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
    mk("tr3", "echo three");
    const split = mk("tr3", "echo three").render(90);
    check("user still splits after toolResult", split.length === 1, JSON.stringify(split));
  }

  // 18. switching/forking sessions rebuilds the transcript: history from the
  // NEW branch must not stack into one row slot (each tool gets its own run).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piS = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piS);
    const bash = tools.get("bash");
    const mk = (id, cmd) => {
      const ctx = {
        args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false,
      };
      return bash.renderCall(ctx.args, theme, ctx);
    };
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    // live turns merge
    mk("s1", "echo one");
    mk("s2", "echo two");
    openRun(mk("s1", "echo one"));
    check("switch: baseline merges", mk("s1", "echo one").render(90).length === 4, JSON.stringify(mk("s1", "echo one").render(90)));
    // resume another session: teardown arms the rebuild; its history renders
    // before the new session_start
    await handlers.get("session_shutdown")[0]({ reason: "resume" }, {});
    const h1 = mk("other1", "echo old one");
    const h2 = mk("other2", "echo old two");
    check("switch: other branch rows stay separate", h1.render(90).length === 1 && h2.render(90).length === 1, `${h1.render(90).length}/${h2.render(90).length}`);
    openRun(h2);
    check("switch: other branch row keeps its own text", mk("other2", "echo old two").render(90)[1].includes("old two"), JSON.stringify(mk("other2", "echo old two").render(90)));
    // after the switch settles, live turns merge again
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    mk("n1", "echo new one");
    mk("n2", "echo new two");
    openRun(mk("n1", "echo new one"));
    const merged = mk("n1", "echo new one").render(90);
    check("switch: live turns merge after settle", merged.length === 4, JSON.stringify(merged));
  }

  // 18b. tree navigation arms the history phase too
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piT = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piT);
    const bash = tools.get("bash");
    const mk = (id, cmd) => bash.renderCall({ command: cmd }, theme, {
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    await handlers.get("session_start")[0]({}, { hasUI: true, sessionManager: { getEntries: () => [] } });
    await handlers.get("session_tree")[0]({}, { sessionManager: { getEntries: () => [] } });
    const t1 = mk("tree1", "echo branch one");
    const t2 = mk("tree2", "echo branch two");
    check("tree: branch rows stay separate", t1.render(90).length === 1 && t2.render(90).length === 1, `${t1.render(90).length}/${t2.render(90).length}`);
    mod.collapseTick(piT);
    mk("tree3", "echo live one");
    const live = mk("tree3", "echo live one").render(90);
    mk("tree4", "echo live two");
    openRun(mk("tree3", "echo live one"));
    const live2 = mk("tree3", "echo live one").render(90);
    check("tree: live merges after settle", live.length === 1 && live2.length === 4, `${live.length}/${live2.length}`);
  }

  // 18c. a transcript rebuild re-registers the SAME ids: rows must keep their
  // existing runs instead of being merged into one (settings changes rebuild).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piR = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piR);
    const bash = tools.get("bash");
    const mk = (id, cmd) => bash.renderCall({ command: cmd }, theme, {
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    mk("rb1", "echo one");
    mk("rb2", "echo two");
    openRun(mk("rb1", "echo one"));
    check("rebuild: baseline merged", mk("rb1", "echo one").render(90).length === 4, "");
    // Simulate outputPad/cache-notice rebuild: same ids rendered again.
    mk("rb1", "echo one");
    mk("rb2", "echo two");
    const again = mk("rb1", "echo one").render(90);
    check("rebuild: rows keep their own runs", again.length === 4, JSON.stringify(again));
  }

  // 18d. session_tree plans the NEW branch before its rows render and prunes
  // the old branch's trace state; the next tick applies the grouped runs.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piTree = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piTree);
    const bash = tools.get("bash");
    const mk = (id, cmd) => bash.renderCall({ command: cmd }, theme, {
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    await handlers.get("session_start")[0]({}, { hasUI: true, sessionManager: { getEntries: () => [] } });
    mk("oldbranch", "echo old");
    check("tree prune: old branch registered before navigation", mod.traceEntries.has("oldbranch"), "");
    const entries = [{
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "ng1", name: "bash", arguments: { command: "echo one" } },
          { type: "toolCall", id: "ng2", name: "bash", arguments: { command: "echo two" } },
        ],
      },
    }];
    const sm = { getEntries: () => entries, getBranch: () => entries, buildContextEntries: () => entries };
    await handlers.get("session_tree")[0]({}, { hasUI: true, sessionManager: sm });
    check("tree prune: old branch entry dropped on session_tree",
      !mod.traceEntries.has("oldbranch"), [...mod.traceEntries.keys()].join(","));
    const g1 = mk("ng1", "echo one");
    const g2 = mk("ng2", "echo two");
    check("tree plan: new branch rows render separately before settle",
      g1.render(90).length === 1 && g2.render(90).length === 1,
      `${g1.render(90).length}/${g2.render(90).length}`);
    mod.collapseTick(piTree);
    openRun(g1);
    check("tree plan: tick merges the planned contiguous run",
      g1.render(90).length === 4, JSON.stringify(g1.render(90)));
  }

  // 18e. Deferred history plans bound their wait and yield to live events:
  // ids that never mount expire after two ticks; a live message discards a
  // stale plan instead of applying it over the new turn.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piE = createMockPi();
    (mod.default ?? mod)(piE);
    const bash = piE.tools.get("bash");
    const mk = (id, cmd) => bash.renderCall({ command: cmd }, theme, {
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    const status = async () => {
      let out = "";
      await piE.commands.get("collapse").handler("", { ui: { notify: (m) => { out += m; } } });
      return out;
    };
    const entries = [{
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "never-mounts", name: "bash", arguments: { command: "echo ghost" } }],
      },
    }];
    const sm = { getEntries: () => entries, getBranch: () => entries, buildContextEntries: () => entries };
    await piE.handlers.get("session_start")[0]({}, { hasUI: true, sessionManager: { getEntries: () => [] } });
    await piE.handlers.get("session_tree")[0]({}, { hasUI: true, sessionManager: sm });
    mod.collapseTick(piE);
    const oneTick = await status();
    check("pending history waits for its ids on the first tick",
      !oneTick.includes("session-tree-settled-expired"), oneTick.slice(-160));
    mod.collapseTick(piE);
    const twoTicks = await status();
    check("pending history expires ids that never mount",
      twoTicks.includes("session-tree-settled-expired"), twoTicks.slice(-200));
    mod.collapseTick(piE);
    const threeTicks = await status();
    check("expired pending history stays settled",
      threeTicks === twoTicks, JSON.stringify({ twoTicks, threeTicks }));

    // Stale plan discarded by a live message before its ids mount.
    resetTrace();
    await piE.handlers.get("session_start")[0]({}, { hasUI: true, sessionManager: { getEntries: () => [] } });
    await piE.handlers.get("session_tree")[0]({}, { hasUI: true, sessionManager: sm });
    await piE.handlers.get("message_start")[0](
      { message: { role: "user", content: [{ type: "text", text: "live now" }] } },
      { sessionManager: { getEntries: () => [] } },
    );
    const forced = await status();
    check("live message discards a stale pending history plan",
      forced.includes("session-tree-settled-live") && !forced.includes("session-tree-settled-expired"),
      forced.slice(-200));
    mk("live-after-stale", "echo live one");
    mk("live-after-stale-2", "echo live two");
    openRun(mk("live-after-stale", "echo live one"));
    const liveOut = mk("live-after-stale", "echo live one").render(90);
    check("live rows merge after a discarded history plan",
      liveOut.length === 4, JSON.stringify(liveOut));
  }

  // 18f. session_tree handler failure still arms the history phase (fail
  // open), and session_compact defers its plan until rows render then merges
  // them on the next tick like startup/tree.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piF = createMockPi();
    (mod.default ?? mod)(piF);
    const status = async () => {
      let out = "";
      await piF.commands.get("collapse").handler("", { ui: { notify: (m) => { out += m; } } });
      return out;
    };
    await piF.handlers.get("session_start")[0]({}, { hasUI: true, sessionManager: { getEntries: () => [] } });
    let threw = false;
    try {
      await piF.handlers.get("session_tree")[0]({}, {
        get sessionManager() { throw new Error("hostile context"); },
      });
    } catch {
      threw = true;
    }
    check("session_tree failure is contained", !threw, "handler threw");
    check("session_tree fallback arms history phase",
      (await status()).includes("session-tree"), (await status()).slice(-160));
    let compactThrew = false;
    try {
      await piF.handlers.get("session_compact")[0]({}, {
        get sessionManager() { throw new Error("hostile compact context"); },
      });
    } catch {
      compactThrew = true;
    }
    check("session_compact failure is contained", !compactThrew, "handler threw");
    check("session_compact fallback arms history phase",
      (await status()).includes("session-compact"), (await status()).slice(-200));

    resetTrace();
    await piF.handlers.get("session_start")[0]({}, { hasUI: true, sessionManager: { getEntries: () => [] } });
    const bash = piF.tools.get("bash");
    const mk = (id, cmd) => bash.renderCall({ command: cmd }, theme, {
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    mk("compact-old", "echo old");
    const compactEntries = [{
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "compact-n1", name: "bash", arguments: { command: "echo one" } },
          { type: "toolCall", id: "compact-n2", name: "bash", arguments: { command: "echo two" } },
        ],
      },
    }];
    const sm = { getEntries: () => compactEntries, getBranch: () => compactEntries, buildContextEntries: () => compactEntries };
    await piF.handlers.get("session_compact")[0]({}, { sessionManager: sm });
    check("compaction prunes the dropped row before the rebuild",
      !mod.traceEntries.has("compact-old"), [...mod.traceEntries.keys()].join(","));
    const c1 = mk("compact-n1", "echo one");
    const c2 = mk("compact-n2", "echo two");
    check("compaction plan waits for its rows to mount",
      c1.render(90).length === 1 && c2.render(90).length === 1,
      `${c1.render(90).length}/${c2.render(90).length}`);
    mod.collapseTick(piF);
    openRun(c1);
    check("compaction plan merges after the tick settles",
      c1.render(90).length === 4, JSON.stringify(c1.render(90)));
    // Empty compaction context still settles: no tools to wait for, and the
    // next live turn merges normally instead of staying in the history phase.
    await piF.handlers.get("session_compact")[0]({}, { sessionManager: { buildContextEntries: () => [] } });
    mod.collapseTick(piF);
    mk("compact-live1", "echo live one");
    mk("compact-live2", "echo live two");
    openRun(mk("compact-live1", "echo live one"));
    const liveAfterCompact = mk("compact-live1", "echo live one").render(90);
    check("empty compaction settles on the next tick",
      liveAfterCompact.length === 4, JSON.stringify(liveAfterCompact));
    mod.collapseTick(piF);
    check("empty compaction plan does not linger",
      !(await status()).includes("session-compact-settled-expired"), (await status()).slice(-200));
  }

  // 18g. session_shutdown arms the history phase for replacement reasons but
  // not for quit.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piG = createMockPi();
    (mod.default ?? mod)(piG);
    const status = async () => {
      let out = "";
      await piG.commands.get("collapse").handler("", { ui: { notify: (m) => { out += m; } } });
      return out;
    };
    await piG.handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    piG.handlers.get("session_shutdown")[0]({ reason: "fork" });
    const afterFork = await status();
    check("shutdown fork arms history phase",
      afterFork.includes("shutdown:fork"), afterFork.slice(-200));
    piG.handlers.get("session_shutdown")[0]({ reason: "quit" });
    const afterQuit = await status();
    check("shutdown quit does not arm history phase",
      afterQuit.includes("shutdown:fork") && !afterQuit.includes("shutdown:quit"),
      afterQuit.slice(-200));
  }

  // 19. sync must not re-serialize args on every render pass (same object
  // comes back each pass; a different object with equal content is no change)
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piJ = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piJ);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    const bash = tools.get("bash");
    // Poison toJSON: if the renderer stringifies the same object again, throw.
    let serialized = 0;
    const args = { command: "echo x" };
    args.toJSON = () => { serialized++; return { command: "echo x" }; };
    const ctx = {
      args, toolCallId: "j1", invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    };
    bash.renderCall(args, theme, ctx);
    const first = serialized;
    bash.renderCall(args, theme, ctx);
    bash.renderCall(args, theme, ctx);
    check("sync serializes args once", first === 1 && serialized === first, `first=${first} calls=${serialized}`);
    // Equal-but-new object: content comparison must still detect no change
    // (row stays single, no duplicate registration).
    const twin = { command: "echo x" };
    bash.renderCall(twin, theme, { ...ctx, args: twin });
    const rows = bash.renderCall(twin, theme, { ...ctx, args: twin }).render(90);
    check("equal args keep one row", rows.length === 1, JSON.stringify(rows));
    // Second pass with the adopted object must not serialize again.
    const beforeTwin = serialized;
    bash.renderCall(twin, theme, { ...ctx, args: twin });
    check("adopted args stop re-serializing", serialized === beforeTwin, `${beforeTwin} -> ${serialized}`);
  }

  // 15d. an open row re-depths live when Pi's expansion flag flips
  //      (ctrl+o) — no second click needed
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piD = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piD);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    const read = tools.get("read");
    const args = { path: "/repo/notes.txt" };
    const body = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join("\n");
    const base = {
      args, invalidate: () => {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, showImages: true,
      isError: false, toolCallId: "depth1", expanded: false,
    };
    read.renderCall(args, theme, base);
    read.renderResult({ content: [{ type: "text", text: body }], details: {} }, { expanded: false, isPartial: false }, theme, { ...base, lastComponent: undefined });
    openRun(read.renderCall(args, theme, base));
    read.renderCall(args, theme, base).children[1].onMouse({ type: "click", button: "left" });
    const atCollapsed = read.renderCall(args, theme, base).render(100).join("\n");
    check("depth follows: collapsed cell first", !atCollapsed.includes("line 14"), "");
    // Pi expands (ctrl+o): same row, no click, must now show the expanded cell.
    const atExpanded = read.renderCall(args, theme, { ...base, expanded: true }).render(100).join("\n");
    check("depth follows: expanded cell after ctrl+o", atExpanded.includes("line 14"), "");
  }

  // 21. ANY tool collapses: extension/MCP tools register through
  // collapseDefinition and get a generic row (name + best argument).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const rows = mod;
    const tools = new Map();
    const handlers = new Map();
    const piE = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piE);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    // A tool with NO renderers of its own, like spawn_agent.
    const bare = {
      name: "spawn_agent",
      description: "Start a background subagent",
      parameters: {},
      async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
    };
    const wrapped = rows.collapseDefinition(bare, piE);
    check("wrapped keeps execute", typeof wrapped.execute === "function", typeof wrapped.execute);
    check("wrapped keeps parameters", wrapped.parameters === bare.parameters, "");
    check("wrapped is self shell", wrapped.renderShell === "self", wrapped.renderShell);
    const ctx = (id, args) => ({
      args, toolCallId: id, invalidate: () => {}, lastComponent: undefined, state: {},
      cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    const args = { name: "api-check", prompt: "Check the API\nmore text" };
    openRun(wrapped.renderCall(args, theme, ctx("e1", args)));
    const row = wrapped.renderCall(args, theme, ctx("e1", args)).render(90);
    check("generic tool collapses to one row", row.length === 3 && isRow(row[1]), JSON.stringify(row));
    check("generic row names the tool", row[1].includes("spawn_agent"), JSON.stringify(row[1]));
    check("generic row shows the argument", row[1].includes("api-check"), JSON.stringify(row[1]));
    // Two different extension tools in one message share a run.
    const other = rows.collapseDefinition({ ...bare, name: "check_subagents" }, piE);
    const oargs = { target: "api-check" };
    other.renderCall(oargs, theme, ctx("e2", oargs));
    openRun(wrapped.renderCall(args, theme, ctx("e1", args)));
    const merged = wrapped.renderCall(args, theme, ctx("e1", args)).render(90);
    check("generic tools share a run", merged.length === 4, JSON.stringify(merged));
    // Result count flows into the row.
    wrapped.renderResult({ content: [{ type: "text", text: "x".repeat(2400) }], details: {} },
      { expanded: false, isPartial: false }, theme, ctx("e1", args));
    const withCount = wrapped.renderCall(args, theme, ctx("e1", args)).render(90);
    check("generic row shows count", withCount[1].includes("2.4k"), JSON.stringify(withCount[1]));
    // A generic row with arguments too long for the row reports the live
    // argument count dot the same way built-ins do when their tail was cut.
    resetTrace();
    const longTool = rows.collapseDefinition({ ...bare, name: "long_args_tool" }, piE);
    const largs = { query: "find", payload: "x".repeat(400) };
    const lctx = { ...ctx("e-long", largs), isPartial: true, executionStarted: true, argsComplete: false };
    openRun(longTool.renderCall(largs, theme, lctx));
    const liveRow = longTool.renderCall(largs, theme, lctx).render(90);
    const liveText = liveRow[1] === undefined ? "" : plainText(liveRow[1]);
    check("generic live row shows streaming argument count when cut",
      liveText.includes("long_args_tool") && /\d\.\dk/.test(liveText),
      JSON.stringify({ liveRow, liveText }));
  }

  // 21b. The opt-in slot: collapse publishes a wrapper other extensions can
  // apply to their own definition, preserving execute and idempotent.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const handlers = new Map();
    const piE = {
      registerTool: () => {},
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
      getAllTools: () => [{ name: "spawn_agent" }, { name: "read" }],
    };
    mod.default(piE);
    const wrap = globalThis.__collapseWrapTool;
    check("slot published", typeof wrap === "function", typeof wrap);
    const def = { name: "spawn_agent", parameters: {}, async execute() { return "ran"; } };
    const wrapped = wrap(def);
    check("slot keeps execute", wrapped.execute === def.execute, "");
    check("slot marks wrapper", wrapped.__collapseWrapped === true, "");
    check("slot is idempotent", wrap(wrapped) === wrapped, "");
    // The report lists tools that never opted in, and not the ones that did.
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    let said = "";
    const reportPi = { ...piE, getAllTools: () => [{ name: "spawn_agent" }, { name: "read" }, { name: "mcp_weird" }] };
    const mod2 = await reuseIndex();
    const handlers2 = new Map();
    mod2.default({ ...reportPi, registerTool: () => {}, registerCommand: (n, o) => handlers2.set("cmd", o),
      on: (e, h) => { if (!handlers2.has(e)) handlers2.set(e, []); handlers2.get(e).push(h); } });
    const wrap2 = globalThis.__collapseWrapTool;
    wrap2({ name: "spawn_agent", parameters: {}, async execute() {} });
    await handlers2.get("cmd").handler("", { ui: { notify: (m) => { said = m; } } });
    check("report lists uncollapsed tools", said.includes("mcp_weird"), said);
    check("report omits wrapped tools", !said.includes("spawn_agent"), said);
  }

  // 23. wrapped foreign tools merge: opting in through the slot makes them
  // own rows, so tool_execution_start must not split the run for them.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const commands = new Map();
    const piW = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: (n, o) => commands.set(n, o),
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piW);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    const read = tools.get("read");
    const mk = (tool, id, args) => {
      const ctx = {
        args, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false,
      };
      return tool.renderCall(ctx.args, theme, ctx);
    };
    mk(read, "r1", { path: "/a" });
    const spawn = mod.collapseDefinition(
      { name: "spawn_agent", description: "d", parameters: {}, async execute() { return {}; } }, piW);
    await handlers.get("tool_execution_start")[0]({ toolName: "spawn_agent", toolCallId: "t-sp", args: {} }, {});
    mk(spawn, "t-sp", { name: "demo" });
    const checker = mod.collapseDefinition(
      { name: "check_subagents", description: "d", parameters: {}, async execute() { return {}; } }, piW);
    await handlers.get("tool_execution_start")[0]({ toolName: "check_subagents", toolCallId: "t-cs", args: {} }, {});
    mk(checker, "t-cs", { target: "demo" });
    openRun(mk(read, "r1", { path: "/a" }));
    const lines = mk(read, "r1", { path: "/a" }).render(80);
    check("wrapped foreign tools share the run", lines.length === 5, JSON.stringify(lines));
    let said = "";
    await commands.get("collapse").handler("", { ui: { notify: (m) => { said = m; } } });
    check("no foreign boundary for wrapped tools", !said.includes("foreign-tool:spawn_agent") && !said.includes("foreign-tool:check_subagents"), said);
  }

  // 24. A wrapped tool with no summarizable args shows just its name:
  // no "…" placeholder, collapsed or opened.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const piW = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: () => {},
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piW);
    const wrapped = mod.collapseDefinition(
      { name: "check_subagents", description: "d", parameters: {}, async execute() { return {}; } }, piW);
    const ctx = (id, args) => ({
      args, toolCallId: id, invalidate: () => {}, lastComponent: undefined, state: {},
      cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    openRun(wrapped.renderCall({ wait: true, timeoutMs: 120000 }, theme, ctx("e1", { wait: true })));
    const row = wrapped.renderCall({ wait: true, timeoutMs: 120000 }, theme, ctx("e1", { wait: true })).render(90);
    // No telling argument: show Pi's own key=value line, not an empty row.
    check("unspecified args show the args line", row.length === 3 && plainText(row[1]) === "▏check_subagents wait=true timeoutMs=120000", JSON.stringify(row));
    // opened (clicked) rows show the same call line
    const opened = wrapped.renderCall({ wait: true }, theme, { ...ctx("e1", { wait: true }), state: {} }).render(90);
    check("opened args-line row has no ellipsis", !opened.some((l) => l.includes("…")), JSON.stringify(opened));
  }

  // 25. post-reload history merges contiguous groups: the rebuild renders
  // one run per tool, then session_start merges each group so repaints cost
  // one blank line per group instead of per tool. Positions never move.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piH = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piH);
    // History pass: phase armed, one run per tool (the pre-reload layout).
    try { mod.armHistoryPhase?.("test-history-pass"); } catch {}
    const read = tools.get("read");
    const bash = tools.get("bash");
    const ctxFor = (id, args) => ({
      args, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    const h1 = read.renderCall({ path: "/a" }, theme, ctxFor("h1", { path: "/a" }));
    const h2 = read.renderCall({ path: "/b" }, theme, ctxFor("h2", { path: "/b" }));
    const h3 = bash.renderCall({ command: "ls" }, theme, ctxFor("h3", { command: "ls" }));
    check("history pass renders separately",
      h1.render(80).length === 1 && h2.render(80).length === 1 && h3.render(80).length === 1,
      `${h1.render(80).length}/${h2.render(80).length}/${h3.render(80).length}`);
    // session_start sees the transcript: h1+h2 contiguous (thinking before
    // AND between tools never splits), h3 after prose.
    const entries = [
      { type: "message", message: { role: "assistant", content: [
        { type: "thinking", thinking: "plan" },
        { type: "toolCall", id: "h1", name: "read", arguments: {} },
        { type: "thinking", thinking: "mid" },
        { type: "toolCall", id: "h2", name: "read", arguments: {} },
      ] } },
      { type: "message", message: { role: "assistant", content: [
        { type: "text", text: "a note" },
        { type: "toolCall", id: "h3", name: "bash", arguments: {} },
      ] } },
    ];
    await handlers.get("session_start")[0](
      {}, { hasUI: false, sessionManager: { getEntries: () => entries } });
    const merged = read.renderCall({ path: "/a" }, theme, ctxFor("h1", { path: "/a" })).render(80);
    openRun(read.renderCall({ path: "/a" }, theme, ctxFor("h1", { path: "/a" })));
    const mergedOpen = read.renderCall({ path: "/a" }, theme, ctxFor("h1", { path: "/a" })).render(80);
    check("contiguous history merges", mergedOpen.length === 4, JSON.stringify(mergedOpen));
    check("thinking between tools merges history",
      plainText(mergedOpen[1]).endsWith("/a") && plainText(mergedOpen[2]).endsWith("/b"), JSON.stringify(mergedOpen));
    check("merged history keeps order",
      plainText(mergedOpen[1]).endsWith("/a") && plainText(mergedOpen[2]).endsWith("/b"), JSON.stringify(mergedOpen));
    openRun(bash.renderCall({ command: "ls" }, theme, ctxFor("h3", { command: "ls" })));
    const alone = bash.renderCall({ command: "ls" }, theme, ctxFor("h3", { command: "ls" })).render(80);
    check("prose-split history stays separate", alone.length === 3 && alone[1].includes("ls"), JSON.stringify(alone));
    // A later branch with only h1 must drop h2/h3 (and their run state)
    // instead of retaining a previous session's args/results forever.
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "h1", name: "read", arguments: {} }] } },
    ] } });
    check("session_start prunes other branch rows",
      mod.traceEntries.has("h1") && !mod.traceEntries.has("h2") && !mod.traceEntries.has("h3"),
      [...mod.traceEntries.keys()].join(","));
  }

  // 25b. startup resume renders history AFTER session_start (`pi -r`):
  // sealing at start time would merge all of history into one run (later
  // slots render empty, thinking rows glue to invisible tools). History
  // keeps one run per tool through the render; the poll settles the plan.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piH = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piH);
    const entries = [
      { type: "message", message: { role: "assistant", content: [
        { type: "thinking", thinking: "first" },
        { type: "text", text: "first prose" },
        { type: "toolCall", id: "r1", name: "bash", arguments: {} },
      ] } },
      { type: "message", message: { role: "assistant", content: [
        { type: "thinking", thinking: "second" },
        { type: "text", text: "second prose" },
        { type: "toolCall", id: "r2", name: "bash", arguments: {} },
      ] } },
    ];
    // pi -r order: start first (empty registry), render after.
    await handlers.get("session_start")[0](
      {}, { hasUI: true, ui: { setWidget: () => {} }, sessionManager: { getBranch: () => entries, getEntries: () => entries } });
    const bash = tools.get("bash");
    const ctxFor = (id, cmd) => ({
      args: { command: cmd }, toolCallId: id, invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    bash.renderCall({ command: "echo one" }, theme, ctxFor("r1", "echo one"));
    bash.renderCall({ command: "echo two" }, theme, ctxFor("r2", "echo two"));
    const s1 = bash.renderCall({ command: "echo one" }, theme, ctxFor("r1", "echo one")).render(80);
    const s2 = bash.renderCall({ command: "echo two" }, theme, ctxFor("r2", "echo two")).render(80);
    check("startup resume keeps history separate", s1.length === 1 && s2.length === 1, `${s1.length}/${s2.length}`);
    // The poll settles the deferred plan; prose-split groups stay separate.
    await globalThis.__collapsePollTick.tick();
    const p1 = bash.renderCall({ command: "echo one" }, theme, ctxFor("r1", "echo one")).render(80);
    const p2 = bash.renderCall({ command: "echo two" }, theme, ctxFor("r2", "echo two")).render(80);
    check("settled history stays separate", p1.length === 1 && p2.length === 1, `${p1.length}/${p2.length}`);
    // Live tool-only turns merge again after the restore settles.
    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    bash.renderCall({ command: "echo live1" }, theme, ctxFor("n1", "echo live1"));
    bash.renderCall({ command: "echo live2" }, theme, ctxFor("n2", "echo live2"));
    openRun(bash.renderCall({ command: "echo live1" }, theme, ctxFor("n1", "echo live1")));
    const live = bash.renderCall({ command: "echo live1" }, theme, ctxFor("n1", "echo live1")).render(80);
    check("live turns merge after restore", live.length === 4, JSON.stringify(live));
  }

  // 25c. settling the deferred merge repaints: contiguous history tools
  // share one run after the poll, so the owner must repaint (2 rows) and
  // the non-owner must go empty — otherwise the stale single row keeps its
  // leading blank and every tool call gains a spacer line.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piH = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piH);
    const entries = [
      { type: "message", message: { role: "assistant", content: [
        { type: "thinking", thinking: "plan" },
        { type: "toolCall", id: "m1", name: "bash", arguments: {} },
        { type: "toolCall", id: "m2", name: "bash", arguments: {} },
      ] } },
    ];
    await handlers.get("session_start")[0](
      {}, { hasUI: true, ui: { setWidget: () => {} }, sessionManager: { getBranch: () => entries, getEntries: () => entries } });
    const bash = tools.get("bash");
    let pokes = 0;
    const ctxFor = (id, cmd) => ({
      args: { command: cmd }, toolCallId: id, invalidate: () => { pokes++; }, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false,
    });
    bash.renderCall({ command: "echo one" }, theme, ctxFor("m1", "echo one"));
    bash.renderCall({ command: "echo two" }, theme, ctxFor("m2", "echo two"));
    pokes = 0;
    await globalThis.__collapsePollTick.tick();
    check("settle repaints merged history", pokes > 0, String(pokes));
    openRun(bash.renderCall({ command: "echo one" }, theme, ctxFor("m1", "echo one")));
    const owner = bash.renderCall({ command: "echo one" }, theme, ctxFor("m1", "echo one")).render(80);
    const nonOwner = bash.renderCall({ command: "echo two" }, theme, ctxFor("m2", "echo two")).render(80);
    check("merged owner shows both rows", owner.length === 4, JSON.stringify(owner));
    check("merged non-owner renders empty", nonOwner.length === 0, JSON.stringify(nonOwner));
  }

  // 26. tree-walk per-row labels: each thinking row shows its own message.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const commands = new Map();
    const piL = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: (n, o) => commands.set(n, o),
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const widgets = new Map();
    const ui = { setWidget: (key, factory) => widgets.set(key, factory), setHiddenThinkingLabel: () => { throw new Error("global setter must not be called"); } };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    check("walker widget registered", widgets.size === 1, [...widgets.keys()].join(","));
    const thinkMsg = (text) => ({ role: "assistant", content: [{ type: "thinking", thinking: text }] });
    const mkRow = (text) => ({
      lastMessage: thinkMsg(text),
      hiddenThinkingLabel: "Thinking...",
      updateContent() {},
      setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    });
    const rowA = mkRow("alpha thinking here");
    const rowB = mkRow("beta thinking here with more words");
    const fakeTui = { children: [{ children: [{ children: [rowA, { junk: true }, rowB] }] }] };
    for (const factory of widgets.values()) factory(fakeTui, {});
    await handlers.get("message_end")[0]({ message: thinkMsg("latest") }, { hasUI: true, ui });
    check("row A shows its own thinking", rowA.hiddenThinkingLabel.includes("alpha"), JSON.stringify(rowA.hiddenThinkingLabel));
    check("row B shows its own thinking", rowB.hiddenThinkingLabel.includes("beta"), JSON.stringify(rowB.hiddenThinkingLabel));
    check("rows differ", rowA.hiddenThinkingLabel !== rowB.hiddenThinkingLabel, `${rowA.hiddenThinkingLabel} vs ${rowB.hiddenThinkingLabel}`);
    let said = "";
    await commands.get("collapse").handler("", { ui: { notify: (m) => { said = m; } } });
    check("collapse reports walk status", said.includes("thinking walk:"), said);
  }

  // 27. walker ignores rows without thinking, junk nodes, and missing handle.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const handlers = new Map();
    const piL = {
      registerTool: () => {},
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    let noHandleLabelCalls = 0;
    const ui = { setWidget: () => {}, setHiddenThinkingLabel: () => { noHandleLabelCalls++; } };
    // reconcile with no TUI handle captured: contained no-op, no global setter
    let noHandleError = null;
    try {
      await handlers.get("message_end")[0]({ message: { role: "assistant", content: [] } }, { hasUI: true, ui });
    } catch (error) {
      noHandleError = error;
    }
    check("no handle message_end is a contained no-op",
      noHandleError === null && noHandleLabelCalls === 0,
      JSON.stringify({ error: String(noHandleError), calls: noHandleLabelCalls }));
    const plain = {
      lastMessage: { role: "assistant", content: [{ type: "text", text: "visible" }] },
      hiddenThinkingLabel: "Thinking...",
      updateContent() {},
      setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    };
    const widgets = [];
    const ui2 = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => { throw new Error("nope"); } };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui: ui2, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [plain, { junk: 1 }, null, "str"] }, {});
    await handlers.get("turn_end")[0]({}, { hasUI: true, ui: ui2 });
    check("thinking-less row keeps stock", plain.hiddenThinkingLabel === "Thinking...", plain.hiddenThinkingLabel);
  }

  // 28. labels converge after finalize: partial streaming message, then final.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const handlers = new Map();
    const piL = {
      registerTool: () => {},
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => { throw new Error("nope"); } };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    const streaming = { role: "assistant", content: [{ type: "thinking", thinking: "partial" }] };
    const row = {
      lastMessage: streaming,
      hiddenThinkingLabel: "Thinking...",
      updateContent() {},
      setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    };
    widgets[0]({ children: [row] }, {});
    await handlers.get("message_end")[0]({ message: streaming }, { hasUI: true, ui });
    check("streaming label applied", row.hiddenThinkingLabel.includes("partial"), row.hiddenThinkingLabel);
    row.lastMessage = { role: "assistant", content: [{ type: "thinking", thinking: "final full thought" }] };
    await handlers.get("turn_end")[0]({}, { hasUI: true, ui });
    check("final label converges", row.hiddenThinkingLabel.includes("final full"), row.hiddenThinkingLabel);
  }

  // 29. detach pass hides only SAFE+hosted thinking rows (flag-gated, default off).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map(), commands = new Map();
    const piL = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: (n, o) => commands.set(n, o),
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const detach = mod;
    detach.resetDetachState?.();
    const think = (t) => ({ type: "thinking", thinking: t });
    const text = (t) => ({ type: "text", text: t });
    const tool = (id) => ({ type: "toolCall", id, name: "read", arguments: {} });
    const mkRow = (message) => ({
      lastMessage: message, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    });
    const msgSafe = { role: "assistant", content: [think("plan a"), tool("h1")], stopReason: "toolUse" };
    const msgText = { role: "assistant", content: [think("plan b"), text("hello"), tool("h2")], stopReason: "toolUse" };
    const msgLonely = { role: "assistant", content: [think("plan c")], stopReason: "stop" };
    const rowSafe = mkRow(msgSafe), rowText = mkRow(msgText), rowLonely = mkRow(msgLonely);
    const chat = { children: [rowSafe, rowText, rowLonely],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    const widgets = [];
    const entries = [
      { id: "e1", type: "message", message: msgSafe },
      { id: "e2", type: "message", message: msgText },
      { id: "e3", type: "message", message: msgLonely },
    ];
    const sessionManager = { getEntries: () => entries };
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    widgets.length = 0;
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager });
    widgets[0]({ children: [chat] }, {});
    widgets[0]({ children: [chat] }, {});
    // flag explicitly off: nothing detached
    process.env.COLLAPSE_HIDE_THINKING = "0";
    let r = detach.detachPass(piL, sessionManager);
    check("flag off detaches nothing", r.detached === 0 && chat.children.length === 3, JSON.stringify(r));
    // flag on (also the default): SAFE rows detach; the thinking-only row
    // attaches to the nearest tool run (previous here).
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (t, id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    bash.renderCall({ command: "echo host" }, theme, mk(bash, "h1", { command: "echo host" }));
    bash.renderCall({ command: "echo two" }, theme, mk(bash, "h2", { command: "echo two" }));
    r = detach.detachPass(piL, sessionManager);
    check("SAFE+hosted row detached", !chat.children.includes(rowSafe), chat.children.length);
    check("text row stays mounted", chat.children.includes(rowText), "");
    check("lonely thinking attaches to prev run", !chat.children.includes(rowLonely), chat.children.length);
    delete process.env.COLLAPSE_HIDE_THINKING;
    detach.resetDetachState?.();
  }

  // 29b. detach is on by default; thinking-only rows attach to the nearest
  // tool run (next preferred, else previous); several keep their own rows.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piN = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piN);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING; // default must be on
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo A" }, theme, mk("n1", { command: "echo A" }));
    await handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
    bash.renderCall({ command: "echo B" }, theme, mk("n2", { command: "echo B" }));
    const thinkMsg = { role: "assistant", content: [{ type: "thinking", thinking: "bridge thought" }], stopReason: "stop" };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const toolA = { toolCallId: "n1" };
    const toolB = { toolCallId: "n2" };
    const chat = { children: [toolA, rowThink, toolB],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    widgets[0]({ children: [chat] }, {});
    const r = detach.detachPass(piN);
    check("thinking-only attaches (default on)", r.detached === 1 && !chat.children.includes(rowThink), JSON.stringify(r));
    check("attached to next run", (detach.runThinkingForTool("n2") ?? "").includes("bridge thought"), detach.runThinkingForTool("n2") ?? "(none)");
    check("previous run keeps nothing", (detach.runThinkingForTool("n1") ?? "") === "", detach.runThinkingForTool("n1") ?? "(none)");
    // A trailing thinking-only row falls back to the previous run; the run
    // then counts two thinking blocks in its header.
    const thinkMsg2 = { role: "assistant", content: [{ type: "thinking", thinking: "trailing thought" }], stopReason: "stop" };
    const rowThink2 = { lastMessage: thinkMsg2, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    chat.children.push(rowThink2);
    const r2 = detach.detachPass(piN);
    check("trailing thinking falls back to prev", r2.detached === 1 && !chat.children.includes(rowThink2), JSON.stringify(r2));
    const ownerHdr = bash.renderCall({ command: "echo B" }, theme, mk("n2", { command: "echo B" })).render(90).map(plainText);
    check("header counts both thinking", ownerHdr.length === 1 && ownerHdr[0].includes("2 thinking"), JSON.stringify(ownerHdr));
    detach.resetDetachState?.();
  }

  // 29c. live thinking before its tools must NOT attach to the previous
  // run: a thinking-only message that ends before its tools render defers
  // (row stays) until the turn's tools land, instead of teleporting into
  // the run across the user-message boundary.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piD = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piD);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [{ children: [] }] }, {});
    bash.renderCall({ command: "echo prev" }, theme, mk("p0", { command: "echo prev" }));
    const prevRun = mod.traceEntries.get("p0").runId;
    // A user message splits the run; the next turn starts with thinking.
    await handlers.get("message_start")[0]({ message: { role: "user", content: "hi" } }, {});
    const thinkMsg = { role: "assistant",
      content: [{ type: "thinking", thinking: "new turn thought" }], stopReason: "toolUse" };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [{ toolCallId: "p0" }, rowThink],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r1 = detach.detachPass(piD);
    check("live thinking defers across a boundary", r1.detached === 0 && chat.children.includes(rowThink), JSON.stringify(r1));
    check("prev run takes nothing", detach.runThinkingCount(prevRun) === 0, String(detach.runThinkingCount(prevRun)));
    // The turn's tools land in the fresh run; the retry attaches there.
    bash.renderCall({ command: "echo new" }, theme, mk("n1", { command: "echo new" }));
    chat.children.push({ toolCallId: "n1" });
    const r2 = detach.detachPass(piD);
    check("deferred thinking joins its own run", r2.detached === 1 && !chat.children.includes(rowThink), JSON.stringify(r2));
    check("own run hosts it", (detach.runThinkingForTool("n1") ?? "").includes("new turn thought"), detach.runThinkingForTool("n1") ?? "(none)");
    check("prev run still takes nothing", detach.runThinkingCount(prevRun) === 0, String(detach.runThinkingCount(prevRun)));
    detach.resetDetachState?.();
  }

  // 29d. a re-detached thinking moves (latest placement wins): Pi rebuilds
  // re-add removed rows, so the same text must never accumulate in two runs.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piM = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piM);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [{ children: [] }] }, {});
    bash.renderCall({ command: "echo A" }, theme, mk("m1", { command: "echo A" }));
    const runA = mod.traceEntries.get("m1").runId;
    const thinkMsg = { role: "assistant",
      content: [{ type: "thinking", thinking: "moving thought" }], stopReason: "toolUse" };
    const chat = { children: [],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    chat.children.push({ toolCallId: "m1" }, rowThink);
    mod.captureWalkerTui({ children: [chat] });
    const r1 = detach.detachPass(piM);
    check("first detach hosts run A", r1.detached === 1 && detach.runThinkingCount(runA) === 1, JSON.stringify(r1));
    // Pi's rebuild re-adds the removed row; a later turn detaches it again.
    await handlers.get("message_start")[0]({ message: { role: "user", content: "next" } }, {});
    bash.renderCall({ command: "echo B" }, theme, mk("m2", { command: "echo B" }));
    const runB = mod.traceEntries.get("m2").runId;
    chat.children.push(rowThink, { toolCallId: "m2" });
    const r2 = detach.detachPass(piM);
    check("second detach moves it", r2.detached === 1, JSON.stringify(r2));
    check("old run releases it", detach.runThinkingCount(runA) === 0, String(detach.runThinkingCount(runA)));
    check("new run hosts it once", detach.runThinkingCount(runB) === 1, String(detach.runThinkingCount(runB)));
    detach.resetDetachState?.();
  }

  // 29e. preview rows use the row width (middle-truncated by the row, not
  // pre-chopped to 64 chars) and carry the thinking size on the right.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piP = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piP);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, bold: (t) => t, italic: (t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [{ children: [] }] }, {});
    bash.renderCall({ command: "echo w" }, theme, mk("w1", { command: "echo w" }));
    const long = "word ".repeat(60);
    const thinkMsg = { role: "assistant", content: [
      { type: "thinking", thinking: long },
      { type: "toolCall", id: "w1", name: "bash", arguments: { command: "echo w" } },
    ], stopReason: "toolUse" };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [{ toolCallId: "w1" }, rowThink],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piP);
    check("long thinking detaches to its host", r.detached === 1, JSON.stringify(r));
    const comp = bash.renderCall({ command: "echo w" }, theme, mk("w1", { command: "echo w" }));
    openRun(comp);
    const prevLine = bash.renderCall({ command: "echo w" }, theme, mk("w1", { command: "echo w" }))
      .render(100).map(plainText).find((l) => l.includes("word")) ?? "";
    check("preview fills the row width", (prevLine.match(/word/g) ?? []).length > 13, JSON.stringify(prevLine.slice(0, 80)));
    check("preview ends with its count", prevLine.trimEnd().endsWith("0.3k"), JSON.stringify(prevLine.slice(-24)));
    detach.resetDetachState?.();
  }

  // 86a. a same-turn content split must not strand thinking: trailing
  // prose bumps the run, but the turn's tools are already rendered, so
  // the thinking still joins them (strict equality with the newest run
  // would defer forever).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piS = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piS);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [{ children: [] }] }, {});
    bash.renderCall({ command: "echo t" }, theme, mk("t1", { command: "echo t" }));
    // Trailing prose in a later message splits the run (rows stay under
    // their content) but stays in the same turn.
    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    await handlers.get("message_update")[0](
      { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      {},
    );
    const thinkMsg = { role: "assistant",
      content: [{ type: "thinking", thinking: "trailing thought" }], stopReason: "toolUse" };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [rowThink, { toolCallId: "t1" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piS);
    check("trailing split keeps the run", r.detached === 1 && !chat.children.includes(rowThink), JSON.stringify(r));
    check("thinking joins its tools", (detach.runThinkingForTool("t1") ?? "").includes("trailing thought"), detach.runThinkingForTool("t1") ?? "(none)");
    detach.resetDetachState?.();
  }

  // 86b. walk-blind trees still attach: with no tool components mounted,
  // the most recently rendered tool's run hosts the thinking (live only).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piB = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piB);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [{ children: [] }] }, {});
    bash.renderCall({ command: "echo t" }, theme, mk("t1", { command: "echo t" }));
    const thinkMsg = { role: "assistant",
      content: [{ type: "thinking", thinking: "blind thought" }], stopReason: "toolUse" };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [rowThink],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piB);
    check("blind tree attaches to newest run", r.detached === 1 && !chat.children.includes(rowThink), JSON.stringify(r));
    check("newest run hosts it", (detach.runThinkingForTool("t1") ?? "").includes("blind thought"), detach.runThinkingForTool("t1") ?? "(none)");
    detach.resetDetachState?.();
  }

  // 86c. thinking-only with nowhere to go collapses in place: a completed
  // thinking with no host run stays mounted but relabels as a header.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piQ = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piQ);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [{ children: [] }] }, {});
    const thinkMsg = { role: "assistant",
      content: [{ type: "thinking", thinking: "solo thought" }], stopReason: "stop" };
    const rowThink = { lastMessage: thinkMsg, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [rowThink],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piQ);
    check("homeless thinking stays mounted", r.detached === 0 && chat.children.includes(rowThink), JSON.stringify(r));
    mod.reconcileThinkingLabels(piQ);
    check("homeless thinking collapses in place", (rowThink.hiddenThinkingLabel ?? "").includes("▸1 thinking"), rowThink.hiddenThinkingLabel);
    detach.resetDetachState?.();
  }

  // 86g. A run header times the whole block, not just its tools: a thinking
  // lead counts, and the block copy is grey italic like every collapsed block.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    mod.resetTraceState?.();
    const tools = new Map(), handlers = new Map();
    const piT = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piT);
    const detach = mod;
    detach.resetDetachState?.();
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const widgets = [];
      const ui = { setWidget: (_k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
      await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
      const bash = tools.get("bash");
      const mk = (id) => ({ args: { command: "echo inc" }, toolCallId: id, invalidate() {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false });
      const comp = () => bash.renderCall({ command: "echo inc" }, theme, mk("inc1"));
      comp();
      // Tool ran for 2s after a 10s thinking lead: the block is 12s.
      const entry = detach.traceEntries.get("inc1");
      entry.startedAt = now;
      entry.endedAt = now + 2000;
      const msg = { role: "assistant", timestamp: now - 10000, durationMs: 10000,
        stopReason: "toolUse", content: [
          { type: "thinking", thinking: "inclusive lead" },
          { type: "toolCall", id: "inc1", name: "bash", arguments: {} },
        ] };
      const row = { lastMessage: msg, hiddenThinkingLabel: "Thinking...",
        updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
      const chat = { children: [row],
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
      mod.captureWalkerTui({ children: [chat] });
      detach.detachPass(piT);
      const header = comp().render(100).join("");
      check("header time includes the thinking lead", header.includes("12s"), JSON.stringify(header));
      check("header copy is grey italic", header.includes("<i>") && header.includes("thinkingText"), JSON.stringify(header));
    } finally {
      Date.now = realNow;
      detach.resetDetachState?.();
    }
  }

  // 86d. a live header shows elapsed time on the right, never arg chars.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piE = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piE);
    const detach = mod;
    detach.resetDetachState?.();
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const realNow = Date.now;
    let mockNow = 1700000000000;
    Date.now = () => mockNow;
    try {
      const live = { args: { command: "sleep 14" }, toolCallId: "w-el", invalidate() {},
        lastComponent: undefined, state: {}, cwd: "/repo",
        executionStarted: true, argsComplete: true, isPartial: true,
        expanded: false, showImages: true, isError: false };
      bash.renderCall(live.args, theme, live);
      mockNow += 14000;
      const header = bash.renderCall(live.args, theme, live).render(120).join("");
      check("live header shows elapsed", header.includes("1 bash") && header.includes("14s"), header.slice(0, 120));
      check("live header shows no arg chars", !/\d\.\dk\b/.test(header), header.slice(0, 120));
    } finally {
      Date.now = realNow;
    }
    detach.resetDetachState?.();
  }

  // 86e. standalone header format: the total block time always rides on
  // the right (including a sub-second `0s`); it is the block's own span,
  // not the time since the label first appeared.
  {
    const labelsLib = await loadLabels();
    const short = labelsLib.standaloneThinkingLabel(1, 500, 100);
    check("standalone shows sub-second time", short.startsWith("▸1 thinking") && short.endsWith("0s") && short.length === 100,
      short);
    const long = labelsLib.standaloneThinkingLabel(1, 114000, 100);
    check("standalone shows 1m54s", long.startsWith("▸1 thinking") && long.includes("1m54s"), long);
    check("standalone fits its width", long.length === 100, `${long.length}`);
  }

  // 86f. standalone duration comes from the message: durationMs when it is
  // complete, wall-clock since the message timestamp while it streams.
  {
    const labelsLib = await loadLabels();
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const realNow = Date.now;
    let mockNow = 1700000000000;
    Date.now = () => mockNow;
    try {
      const doneMsg = {
        role: "assistant",
        stopReason: "stop",
        timestamp: mockNow - 12000,
        durationMs: 12000,
        content: [{ type: "thinking", thinking: "done thinking" }],
      };
      const doneRow = {
        lastMessage: doneMsg, hiddenThinkingLabel: "Thinking...", isStreaming: false,
        setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; }, updateContent() {},
      };
      labelsLib.captureWalkerTui({ children: [doneRow] });
      labelsLib.setStandaloneThinking(doneMsg, true);
      labelsLib.reconcileThinkingLabels(piS);
      check("standalone uses the message duration", /12s\s*$/.test(doneRow.hiddenThinkingLabel), doneRow.hiddenThinkingLabel);

      const liveMsg = {
        role: "assistant",
        timestamp: mockNow - 2500,
        durationMs: null,
        content: [{ type: "thinking", thinking: "live thinking" }],
      };
      const liveRow = {
        lastMessage: liveMsg, hiddenThinkingLabel: "Thinking...", isStreaming: true,
        setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; }, updateContent() {},
      };
      labelsLib.captureWalkerTui({ children: [liveRow] });
      labelsLib.setStandaloneThinking(liveMsg, true);
      labelsLib.reconcileThinkingLabels(piS);
      check("standalone counts live time from message start", /2s\s*$/.test(liveRow.hiddenThinkingLabel), liveRow.hiddenThinkingLabel);
    } finally {
      Date.now = realNow;
    }
  }

  // 29f. partial detach: a MIXED message (prose + thinking + tools) keeps
  // its prose row mounted but loses only the thinking children; the run
  // still counts the thinking. Streaming, stock-labeled, and
  // click-opened runs never partial-detach.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piX = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piX);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const think = (t) => ({ type: "thinking", thinking: t });
    const text = (t) => ({ type: "text", text: t });
    const tool = (id) => ({ type: "toolCall", id, name: "bash", arguments: {} });
    const mouseKid = (labelText) => ({ onMouse() {}, child: { text: labelText } });
    const mkMixedRow = (message, label, overrides) => {
      const prose = { markdown: "prose" };
      const kid = mouseKid(label);
      const container = { children: [prose, kid],
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
      return { row: { lastMessage: message, hiddenThinkingLabel: label,
        updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
        thinkingVisibilityOverrides: overrides, contentContainer: container }, container, kid, prose };
    };
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo hp" }, theme, mk("hp", { command: "echo hp" }));
    // P1: completed mixed message with our label: kid goes, prose stays.
    const msgP1 = { role: "assistant", content: [text("hello"), think("plan p1"), tool("hp")], stopReason: "toolUse" };
    const m1 = mkMixedRow(msgP1, "\u2026plan p1 0.1k");
    // Pi mounts the assistant row first, then its tool components; that
    // order decides whether the run block sits above or below the row.
    const chat = { children: [m1.row, { toolCallId: "hp" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r1 = detach.detachPass(piX);
    check("partial removes only the thinking kid", r1.detached === 1 && !m1.container.children.includes(m1.kid) && m1.container.children.includes(m1.prose), JSON.stringify(r1));
    check("partial keeps the prose row mounted", chat.children.includes(m1.row), "");
    check("partial still counts the thinking", (detach.runThinkingForTool("hp") ?? "").includes("plan p1"), detach.runThinkingForTool("hp") ?? "(none)");
    // P2: streaming mixed message never partial-detaches (no flicker).
    const msgP2 = { role: "assistant", content: [text("hello"), think("plan p2"), tool("hp")] };
    const m2 = mkMixedRow(msgP2, "\u2026plan p2 0.1k");
    chat.children.push(m2.row);
    const r2 = detach.detachPass(piX);
    check("streaming mixed stays whole", r2.detached === 0 && m2.container.children.includes(m2.kid), JSON.stringify(r2));
    // P3: stock-labeled mixed row stays whole (conservative).
    const msgP3 = { role: "assistant", content: [text("hello"), think("plan p3"), tool("hp")], stopReason: "toolUse" };
    const m3 = mkMixedRow(msgP3, "Thinking...");
    chat.children.push(m3.row);
    const r3 = detach.detachPass(piX);
    check("stock-labeled mixed stays whole", r3.detached === 0 && m3.container.children.includes(m3.kid), JSON.stringify(r3));
    // P4: click-opened thinking run vetoes the partial.
    const msgP4 = { role: "assistant", content: [text("hello"), think("plan p4"), tool("hp")], stopReason: "toolUse" };
    const m4 = mkMixedRow(msgP4, "\u2026plan p4 0.1k", new Map([[0, false]]));
    chat.children.push(m4.row);
    const r4 = detach.detachPass(piX);
    check("click-opened mixed stays whole", r4.detached === 0 && m4.container.children.includes(m4.kid), JSON.stringify(r4));
    detach.resetDetachState?.();
  }

  // 29g. previews interleave with tool rows in transcript order: each
  // thinking renders next to the tools it informs, not clustered at top.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piY = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piY);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    // One registry (no callContext: it resets).
    const base = { invalidate() {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false };
    const mk = (id, cmd) => ({ ...base, args: { command: cmd }, toolCallId: id });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo one" }, theme, mk("i1", "echo one"));
    bash.renderCall({ command: "echo two" }, theme, mk("i2", "echo two"));
    const mkRow = (text) => ({ lastMessage: { role: "assistant",
        content: [{ type: "thinking", thinking: text }], stopReason: "stop" },
      hiddenThinkingLabel: `\u2026${text} 0.1k`,
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } });
    const row1 = mkRow("first thought");
    const row2 = mkRow("second thought");
    const chat = { children: [row1, { toolCallId: "i1" }, row2, { toolCallId: "i2" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piY);
    check("both thinkings detach", r.detached === 2, JSON.stringify(r));
    const comp = () => bash.renderCall({ command: "echo one" }, theme, mk("i1", "echo one"));
    openRun(comp());
    const lines = comp().render(90).map(plainText);
    const at = (s) => lines.findIndex((l) => l.includes(s));
    check("previews interleave in transcript order",
      at("first thought") >= 0 && at("first thought") < at("echo one") &&
      at("echo one") < at("second thought") && at("second thought") < at("echo two"),
      JSON.stringify(lines));
    check("preview starts with text, not an ellipsis",
      lines.some((l) => l.startsWith("\u258ffirst")) && !lines.some((l) => l.startsWith("\u258f\u2026")),
      JSON.stringify(lines));
    detach.resetDetachState?.();
  }

  // 29h. walk-blind thinking (no tool components mounted) keeps the legacy
  // top position: without neighbors there is nothing to interleave with.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piZ = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piZ);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const base = { invalidate() {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false };
    const mk = (id, cmd) => ({ ...base, args: { command: cmd }, toolCallId: id });
    bash.renderCall({ command: "echo one" }, theme, mk("j1", "echo one"));
    bash.renderCall({ command: "echo two" }, theme, mk("j2", "echo two"));
    const thinkMsg = { role: "assistant", content: [{ type: "thinking", thinking: "blind thought" }], stopReason: "stop" };
    const rowBlind = { lastMessage: thinkMsg, hiddenThinkingLabel: "\u2026blind thought 0.1k",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const entries = [
      { id: "e1", type: "message", message: { role: "assistant",
        content: [{ type: "toolCall", id: "j1", name: "bash", arguments: {} }] } },
      { id: "e2", type: "message", message: thinkMsg },
      { id: "e3", type: "message", message: { role: "assistant",
        content: [{ type: "toolCall", id: "j2", name: "bash", arguments: {} }] } },
    ];
    const sm = { getEntries: () => entries };
    const chat = { children: [rowBlind],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: sm });
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piZ, sm);
    check("blind thinking attaches", r.detached === 1, JSON.stringify(r));
    const comp = () => bash.renderCall({ command: "echo one" }, theme, mk("j1", "echo one"));
    openRun(comp());
    const lines = comp().render(90).map(plainText);
    check("blind preview stays on top",
      lines.findIndex((l) => l.includes("blind thought")) < lines.findIndex((l) => l.includes("echo one")),
      JSON.stringify(lines));
    detach.resetDetachState?.();
  }

  // 29i. thinking never attaches across a visible message: it joins the
  // nearest in-segment tool run (backward here), not the run past prose.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piV = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piV);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const base = { invalidate() {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false };
    const mk = (id, cmd) => ({ ...base, args: { command: cmd }, toolCallId: id });
    const msgP = { role: "assistant", content: [{ type: "toolCall", id: "p1", name: "bash", arguments: {} }] };
    const msgB = { role: "assistant", content: [{ type: "thinking", thinking: "mid thought" }], stopReason: "stop" };
    const msgU = { role: "user", content: [{ type: "text", text: "hey" }] };
    const msgC = { role: "assistant", content: [{ type: "toolCall", id: "n1", name: "bash", arguments: {} }] };
    const entries = [
      { id: "e1", type: "message", message: msgP },
      { id: "e2", type: "message", message: msgB },
      { id: "e3", type: "message", message: msgU },
      { id: "e4", type: "message", message: msgC },
    ];
    const sm = { getEntries: () => entries };
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: sm });
    // History phase: one run per tool (positions unknown yet).
    bash.renderCall({ command: "echo prev" }, theme, mk("p1", "echo prev"));
    bash.renderCall({ command: "echo next" }, theme, mk("n1", "echo next"));
    const prevRun = mod.traceEntries.get("p1").runId;
    const nextRun = mod.traceEntries.get("n1").runId;
    const rowThink = { lastMessage: msgB, hiddenThinkingLabel: "\u2026mid thought 0.1k",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [{ toolCallId: "p1" }, rowThink, { toolCallId: "n1" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piV, sm);
    check("thinking crosses no visible message", r.detached === 1, JSON.stringify(r));
    check("thinking joins the pre-prose run", (detach.runThinkingForTool("p1") ?? "").includes("mid thought"), detach.runThinkingForTool("p1") ?? "(none)");
    check("post-prose run takes nothing", detach.runThinkingCount(nextRun) === 0, String(detach.runThinkingCount(nextRun)));
    check("pre-prose run hosts it", detach.runThinkingCount(prevRun) === 1, String(detach.runThinkingCount(prevRun)));
    detach.resetDetachState?.();
  }

  // 29j. thinking with tools only past a visible message stands alone
  // (`N thinking` in place) instead of teleporting across the prose.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piW2 = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piW2);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const base = { invalidate() {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false };
    const mk = (id, cmd) => ({ ...base, args: { command: cmd }, toolCallId: id });
    const msgB = { role: "assistant", content: [{ type: "thinking", thinking: "lone thought" }], stopReason: "stop" };
    const msgT = { role: "assistant", content: [{ type: "text", text: "a note" }], stopReason: "stop" };
    const msgC = { role: "assistant", content: [{ type: "toolCall", id: "n1", name: "bash", arguments: {} }] };
    const entries = [
      { id: "e1", type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } },
      { id: "e2", type: "message", message: msgB },
      { id: "e3", type: "message", message: msgT },
      { id: "e4", type: "message", message: msgC },
    ];
    const sm = { getEntries: () => entries };
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: sm });
    bash.renderCall({ command: "echo next" }, theme, mk("n1", "echo next"));
    const rowThink = { lastMessage: msgB, hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [rowThink, { toolCallId: "n1" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piW2, sm);
    check("nothing past prose is taken", r.detached === 0 && chat.children.includes(rowThink), JSON.stringify(r));
    await handlers.get("message_end")[0]({ message: msgB }, {});
    check("lone thinking stands alone", (rowThink.hiddenThinkingLabel ?? "").includes("1 thinking"), rowThink.hiddenThinkingLabel);
    detach.resetDetachState?.();
  }

  // 29k. live placement never crosses mounted prose: a live thinking with
  // live prose between it and its tools defers (no entries yet to consult,
  // so the tree order decides), instead of attaching across the prose.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piK = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piK);
    const detach = mod;
    detach.resetDetachState?.();
    delete process.env.COLLAPSE_HIDE_THINKING;
    const bash = tools.get("bash");
    const theme = { fg: (c, t) => t, style: (t) => t };
    const base = { invalidate() {}, lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false };
    const mk = (id, cmd) => ({ ...base, args: { command: cmd }, toolCallId: id });
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo live" }, theme, mk("k1", "echo live"));
    const liveThink = { role: "assistant",
      content: [{ type: "thinking", thinking: "live thought" }], stopReason: "stop" };
    const rowThink = { lastMessage: liveThink, hiddenThinkingLabel: "\u2026live thought 0.1k",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const proseRow = { lastMessage: { role: "assistant",
        content: [{ type: "text", text: "Rule confirmed: attach within the segment." }] },
      hiddenThinkingLabel: "P",
      updateContent() {}, setHiddenThinkingLabel() {} };
    const chat = { children: [rowThink, proseRow, { toolCallId: "k1" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piK);
    check("live thinking defers past live prose", r.detached === 0 && chat.children.includes(rowThink), JSON.stringify(r));
    detach.resetDetachState?.();
  }

  // 30. fail-open coupling: replacement preview renders iff detach confirmed.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piL = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const detach = mod;
    detach.resetDetachState?.();
    await withEnv({ COLLAPSE_HIDE_THINKING: "1" }, async () => {
    const theme = { fg: (c, t) => t, bold: (t) => t, italic: (t) => t, style: (t) => t };
    const bash = tools.get("bash");
    const mk = (t, id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const out1 = bash.renderCall({ command: "echo one" }, theme, mk(bash, "f1", { command: "echo one" }));
    const lines1 = out1.render(100);
    check("no preview without confirmed detach", !lines1.some((l) => l.includes("plan")), lines1.length);
    // confirm detach for run of f1 via the recorded id, then re-render builds preview
    const msg = { role: "assistant", content: [
      { type: "thinking", thinking: "plan for one" },
      { type: "toolCall", id: "f1", name: "bash", arguments: {} },
    ], stopReason: "toolUse" };
    const fakeParent = { children: [], removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    const row = { lastMessage: msg, hiddenThinkingLabel: "T", updateContent() {}, setHiddenThinkingLabel() {} };
    fakeParent.children.push(row);
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    widgets[0]({ children: [fakeParent] }, {});
    detach.detachPass(piL, { getEntries: () => [{ id: "ef1", type: "message", message: msg }] });
    const out2comp = () => bash.renderCall({ command: "echo one" }, theme, mk(bash, "f1", { command: "echo one" }));
    openRun(out2comp());
    const lines2 = out2comp().render(100);
    check("preview appears after confirmed detach", lines2.some((l) => l.includes("plan for one")), lines2.join("|").slice(0, 160));
    const prevLine2 = lines2.map(plainText).find((l) => l.includes("plan for one")) ?? "";
    check("preview row carries its count", /0\.0k\s*$/.test(prevLine2.trimEnd()), JSON.stringify(prevLine2));
    detach.resetDetachState?.();
    });
  }

  // 31. session_start backfills history rows and stashes text for reload.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map(), commands = new Map();
    const piL = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: (n, o) => commands.set(n, o),
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const detach = mod;
    detach.resetDetachState?.();
    await withEnv({ COLLAPSE_HIDE_THINKING: "1" }, async () => {
    const theme = { fg: (c, t) => t, style: (t) => t };
    const read = tools.get("read");
    const mk = (t, id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const histMsg = { role: "assistant", content: [
      { type: "thinking", thinking: "historical plan" },
      { type: "toolCall", id: "old1", name: "read", arguments: { path: "/f" } },
    ], stopReason: "toolUse" };
    const histRow = { lastMessage: histMsg, hiddenThinkingLabel: "T", updateContent() {}, setHiddenThinkingLabel() {} };
    const chat = { children: [histRow],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    const widgets = [];
    const sessionManager = { getEntries: () => [
      { id: "hid1", type: "message", message: histMsg },
      { id: "hid1r", type: "message", message: { role: "toolResult", toolCallId: "old1", content: [{ type: "text", text: "ok" }] } },
    ]};
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager });
    widgets[0]({ children: [chat] }, {});
    read.renderCall({ path: "/f" }, theme, mk(read, "old1", { path: "/f" }));
    const said = [];
    await commands.get("collapse").handler("", { ui: { notify: (m) => said.push(m) } });
    check("history row detached at startup", !chat.children.includes(histRow), chat.children.length);
    check("stash has history text", (detach.runThinkingForTool("old1") ?? "").includes("historical plan"), detach.runThinkingForTool("old1") ?? "(none)");
    check("collapse reports hidden count", said.join("").includes("hidden:"), said.join("").slice(0, 200));
    detach.resetDetachState?.();
    });
  }

  // 32. reload replanning: detach after applyPlannedRuns, or the preview
  // keys a stale run id (caught live: hidden:1 reported, no preview row).
  // Same container cleared+rebuilt (production reload shape), so the
  // session_start detach sees the fresh rows directly.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map(), handlers = new Map();
    const piL = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const detach = mod;
    detach.resetDetachState?.();
    await withEnv({ COLLAPSE_HIDE_THINKING: "1" }, async () => {
    const theme = { fg: (c, t) => t, bold: (t) => t, italic: (t) => t, style: (t) => t };
    const read = tools.get("read");
    const mk = (t, id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const histMsg = { role: "assistant", content: [
      { type: "thinking", thinking: "reloadable plan" },
      { type: "toolCall", id: "rr1", name: "read", arguments: { path: "/g" } },
    ], stopReason: "toolUse" };
    const entries = [
      { id: "rid1", type: "message", message: histMsg },
      { id: "rid1r", type: "message", message: { role: "toolResult", toolCallId: "rr1", content: [{ type: "text", text: "ok" }] } },
    ];
    const sm = { getEntries: () => entries };
    const widgets = [];
    const ui = { setWidget: (k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    // session 1: handle captured, row detached live.
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: sm });
    const chat = { children: [],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    const row1 = { lastMessage: histMsg, hiddenThinkingLabel: "T", updateContent() {}, setHiddenThinkingLabel() {} };
    chat.children.push(row1);
    widgets[0]({ children: [chat] }, {});
    read.renderCall({ path: "/g" }, theme, mk(read, "rr1", { path: "/g" }));
    detach.detachPass(piL, sm);
    check("session 1 detached", !chat.children.includes(row1), "");
    // reload: same container cleared+rebuilt with fresh rows, same message
    // refs (entry.message identity holds); rebuild renders before the event.
    const row2 = { lastMessage: histMsg, hiddenThinkingLabel: "T", updateContent() {}, setHiddenThinkingLabel() {} };
    chat.children.push(row2);
    read.renderCall({ path: "/g" }, theme, mk(read, "rr1", { path: "/g" }));
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: sm });
    const outComp = () => read.renderCall({ path: "/g" }, theme, mk(read, "rr1", { path: "/g" }));
    openRun(outComp());
    const out = outComp();
    const lines = out.render(100).join("\n");
    check("reload detaches fresh row", !chat.children.includes(row2), chat.children.length);
    check("preview keys the final run", lines.includes("reloadable plan"), lines.slice(0, 160));
    detach.resetDetachState?.();
    });
  }

  // 33. event handlers leak no return values Pi validates (user_bash
  // rejected traceBoundary's string: "Invalid user_bash handler result").
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const handlers = new Map();
    const piL = {
      registerTool: () => {},
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    for (const [name, fns] of handlers) {
      for (const fn of fns) {
        let r;
        try {
          r = fn({ message: { role: "assistant", content: [] } }, { hasUI: false, ui: {}, sessionManager: { getEntries: () => [] } });
          if (r && typeof r.then === "function") await r;
        } catch { continue; }
        check(`handler ${name} returns undefined`, r === undefined, `${name} returned ${JSON.stringify(r)}`);
      }
    }
  }

  // 34-44 run on a FRESH activation: the shared reset slot now belongs to
  // a later import (block 33 reassigns it), so the outer registry keeps
  // stale runs that fresh ids would join (block 17 hit the same quirk).
  // A private instance keeps ownership assertions deterministic.
  const modW = await reuseIndex();
  const piW = createMockPi();
  (modW.default ?? modW)(piW);
  resetTrace = modW.resetTraceState ?? resetTrace;
  // Doubles mirror Pi's real class names (constructor.name checks must match).
  class Spacer { render() { return [""]; } }
  class Text { constructor(text) { this.text = text; } render() { return [this.text]; } }
  class MouseRegion { constructor(child) { this.child = child; } }
  class Markdown { constructor(text) { this.text = text; } }
  // Mirror Pi's real nesting: spacers/labels live in contentContainer.
  const thinkingRow = (children) => {
    const contentContainer = {
      children,
      removeChild(c) {
        const list = this.children;
        const i = list.indexOf(c);
        if (i >= 0) list.splice(i, 1);
      },
    };
    return {
      lastMessage: { role: "assistant", content: [{ type: "thinking", thinking: "x" }] },
      hiddenThinkingLabel: "T",
      updateContent() {},
      setHiddenThinkingLabel(label) { this.hiddenThinkingLabel = label; },
      children: [contentContainer],
      contentContainer,
    };
  };
  const toolComp = (id, shell, lines) => ({
    toolCallId: id,
    getRenderShell: () => shell,
    render: (_w) => [...lines],
    handleMouse: (e) => (e.y <= 0 || e.y > lines.length - 1 ? undefined : `hit${e.y - 1}`),
  });

  // 34. render-wrap strips the tool component's leading blank (run owner only)
  {
    check("wrappingPass exported", typeof modW.wrappingPass === "function", typeof modW.wrappingPass);
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-wrap" });
    read.renderCall(ctx.args, theme, ctx); // registers trace entry; t-wrap owns its run
    const fake = toolComp("t-wrap", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]), fake] });
    const res = modW.wrappingPass(piW);
    check("owner wrapped", res && res.wrapped === 1, JSON.stringify(res));
    const out = fake.render(100);
    check("leading blank stripped", out.length === 1 && out[0] === "› read /a", JSON.stringify(out));
  }

  // 34b. prose above the block keeps the blank: the run must not glue to
  // a visible message (the missing blank the user reported).
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/b" }, toolCallId: "t-wrap2" });
    read.renderCall(ctx.args, theme, ctx);
    const prosePrev = {
      lastMessage: { role: "assistant", content: [{ type: "text", text: "fixing the bug" }] },
      hiddenThinkingLabel: "T",
      updateContent() {},
      setHiddenThinkingLabel() {},
    };
    const fake = toolComp("t-wrap2", "self", ["", "› read /b"]);
    modW.captureWalkerTui({ children: [prosePrev, fake] });
    modW.wrappingPass(piW);
    const out = fake.render(100);
    check("blank kept after prose", out.length === 2 && out[0] === "", JSON.stringify(out));
  }

  // 35. clicks re-base by exactly the stripped line (Pi rejects y<=0, delegates y-1)
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-click" });
    read.renderCall(ctx.args, theme, ctx);
    const fake = toolComp("t-click", "self", ["", "r1", "r2"]);
    modW.captureWalkerTui({ children: [thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]), fake] });
    modW.wrappingPass(piW);
    check("displayed y=0 reaches content row 0", fake.handleMouse({ y: 0 }) === "hit0", String(fake.handleMouse({ y: 0 })));
    check("displayed y=1 reaches content row 1", fake.handleMouse({ y: 1 }) === "hit1", String(fake.handleMouse({ y: 1 })));
    check("above-block click hits nothing", fake.handleMouse({ y: -1 }) === undefined, String(fake.handleMouse({ y: -1 })));
    check("below-block click hits nothing", fake.handleMouse({ y: 2 }) === undefined, String(fake.handleMouse({ y: 2 })));
    // A visibility toggle keeps the blank in visible mode: the click shadow
    // must follow what the last render did, not re-base unconditionally.
    fake.render(100);
    piW._hidden = false;
    fake.render(100);
    check("visible-mode click keeps stock y", fake.handleMouse({ y: 0 }) === undefined, String(fake.handleMouse({ y: 0 })));
    check("visible-mode click row 0 still hits", fake.handleMouse({ y: 1 }) === "hit0", String(fake.handleMouse({ y: 1 })));
    piW._hidden = true;
    fake.render(100);
    check("hidden-mode click re-bases again", fake.handleMouse({ y: 0 }) === "hit0", String(fake.handleMouse({ y: 0 })));
  }

  // 36. only the run owner is ever wrapped
  {
    resetTrace();
    const read = piW.tools.get("read");
    const bash = piW.tools.get("bash");
    const c1 = callContext({ args: { path: "/a" }, toolCallId: "t-own" });
    read.renderCall(c1.ctx.args, theme, c1.ctx);
    bash.renderCall({ command: "ls" }, theme, { ...c1.ctx, args: { command: "ls" }, state: {}, toolCallId: "t-next" });
    const owner = toolComp("t-own", "self", ["", "› t-own"]);
    const nonOwner = toolComp("t-next", "self", ["", "› t-next"]);
    const foreign = toolComp("t-foreign", "self", ["", "› t-foreign"]);
    const stock = toolComp("t-stock", "default", ["", "› t-stock"]);
    modW.captureWalkerTui({ children: [thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]), owner, nonOwner, foreign, stock] });
    const res = modW.wrappingPass(piW);
    check("only owner wrapped", res.wrapped === 1, JSON.stringify(res));
    check("owner stripped", owner.render(100)[0] === "› t-own", JSON.stringify(owner.render(100)));
    check("non-owner untouched", nonOwner.render(100)[0] === "", JSON.stringify(nonOwner.render(100)));
    check("foreign untouched", foreign.render(100)[0] === "", JSON.stringify(foreign.render(100)));
    check("default-shell untouched", stock.render(100)[0] === "", JSON.stringify(stock.render(100)));
    // Visible mode: previously wrapped instances self-bypass, nothing new wraps.
    piW._hidden = false;
    const resV = modW.wrappingPass(piW);
    check("visible mode wraps nothing", resV.wrapped === 0, JSON.stringify(resV));
    check("visible mode restores blank", owner.render(100)[0] === "", JSON.stringify(owner.render(100)));
    piW._hidden = true;
  }

  // 37. wrapping is idempotent and reversible
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-re" });
    read.renderCall(ctx.args, theme, ctx);
    const fake = toolComp("t-re", "self", ["", "r1", "r2"]);
    modW.captureWalkerTui({ children: [thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]), fake] });
    const res1 = modW.wrappingPass(piW);
    const res2 = modW.wrappingPass(piW);
    check("first pass wraps", res1.wrapped === 1, JSON.stringify(res1));
    check("second pass wraps nothing new", res2.wrapped === 0 && res2.already === 1, JSON.stringify(res2));
    check("exactly one line stripped", JSON.stringify(fake.render(100)) === JSON.stringify(["r1", "r2"]), JSON.stringify(fake.render(100)));
    modW.unwrapAll();
    check("unwrap restores blank", fake.render(100)[0] === "", JSON.stringify(fake.render(100)));
    check("unwrap restores clicks", fake.handleMouse({ y: 1 }) === "hit0", String(fake.handleMouse({ y: 1 })));
  }

  // 38. fresh instances wrap after rebuild; empty tree is a no-op
  {
    modW.captureWalkerTui({ children: [] });
    const res = modW.wrappingPass(piW);
    check("empty tree wraps nothing", res.wrapped === 0, JSON.stringify(res));
    check("wrap status reported", /wrapped|idle|inactive/.test(modW.wrapStatus()), modW.wrapStatus());
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-new" });
    read.renderCall(ctx.args, theme, ctx);
    // Rebuild replaces the instance: a fresh object with the same id wraps.
    const fresh = toolComp("t-new", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]), fresh] });
    const res2 = modW.wrappingPass(piW);
    check("fresh instance wraps", res2.wrapped === 1 && fresh.render(100)[0] === "› read /a", JSON.stringify(res2));
    modW.captureWalkerTui({ children: [] });
  }

  // 39. prose directly above the owner keeps the separator (and clicks stay stock)
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-prose" });
    read.renderCall(ctx.args, theme, ctx);
    const prosePrev = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking...")), new Spacer(), new Markdown("some prose")]);
    const fake = toolComp("t-prose", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [prosePrev, fake] });
    const res = modW.wrappingPass(piW);
    check("prose-prev owner still wrapped", res.wrapped === 1, JSON.stringify(res));
    check("prose-prev keeps blank", JSON.stringify(fake.render(100)) === JSON.stringify(["", "› read /a"]), JSON.stringify(fake.render(100)));
    check("blank click hits nothing", fake.handleMouse({ y: 0 }) === undefined, String(fake.handleMouse({ y: 0 })));
    check("content click still hits", fake.handleMouse({ y: 1 }) === "hit0", String(fake.handleMouse({ y: 1 })));
  }

  // 40. a tool row above the owner still glues (r31 tool-to-tool contiguity)
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-chain" });
    read.renderCall(ctx.args, theme, ctx);
    const prevTool = toolComp("t-prev", "self", ["", "› prev"]);
    const fake = toolComp("t-chain", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [prevTool, fake] });
    const res = modW.wrappingPass(piW);
    check("tool-prev owner wrapped", res.wrapped === 1, JSON.stringify(res));
    check("tool-prev glues", fake.render(100)[0] === "› read /a", JSON.stringify(fake.render(100)));
  }

  // 41. a first-child owner keeps its blank (nothing rendered above it)
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-first" });
    read.renderCall(ctx.args, theme, ctx);
    const fake = toolComp("t-first", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [fake] });
    modW.wrappingPass(piW);
    check("first-child keeps blank", JSON.stringify(fake.render(100)) === JSON.stringify(["", "› read /a"]), JSON.stringify(fake.render(100)));
  }

  // 42. a thinking-only row directly after tools loses its leading spacer
  {
    resetTrace();
    const prevTool = toolComp("t-before", "self", ["", "› prev"]);
    const label = new MouseRegion(new Text("Thinking..."));
    const row = thinkingRow([new Spacer(), label]);
    modW.captureWalkerTui({ children: [prevTool, row] });
    const res = modW.wrappingPass(piW);
    check("leading spacer dropped", res.spacers === 1, JSON.stringify(res));
    check("spacer gone, label kept", row.contentContainer.children.length === 1 && row.contentContainer.children[0] === label, JSON.stringify(row.contentContainer.children.length));
    // Prose rows and non-tool predecessors are untouched.
    const prose = thinkingRow([new Spacer(), new Markdown("prose")]);
    const row2 = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    modW.captureWalkerTui({ children: [prose, row2] });
    const res2 = modW.wrappingPass(piW);
    check("non-tool predecessor keeps spacer", res2.spacers === 0 && row2.contentContainer.children.length === 2, `${res2.spacers}/${row2.contentContainer.children.length}`);
  }

  // 43. spacer surgery is idempotent and visible-mode skips it
  {
    resetTrace();
    const prevTool = toolComp("t-b3", "self", ["", "› prev"]);
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    modW.captureWalkerTui({ children: [prevTool, row] });
    modW.wrappingPass(piW);
    const res2 = modW.wrappingPass(piW);
    check("second pass drops nothing new", res2.spacers === 0, JSON.stringify(res2));
    check("label survives re-pass", row.contentContainer.children.length === 1, String(row.contentContainer.children.length));
    piW._hidden = false;
    const rowV = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    modW.captureWalkerTui({ children: [prevTool, rowV] });
    const resV = modW.wrappingPass(piW);
    check("visible mode keeps spacer", resV.spacers === 0 && rowV.contentContainer.children.length === 2, `${resV.spacers}/${rowV.contentContainer.children.length}`);
    piW._hidden = true;
    modW.captureWalkerTui({ children: [] });
  }

  // 44. [text, thinking] order still glues: the label trails, prose keeps its own seam
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-order" });
    read.renderCall(ctx.args, theme, ctx);
    const prev = thinkingRow([new Spacer(), new Markdown("prose first"), new MouseRegion(new Text("Thinking..."))]);
    const fake = toolComp("t-order", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [prev, fake] });
    modW.wrappingPass(piW);
    check("trailing label glues", fake.render(100)[0] === "› read /a", JSON.stringify(fake.render(100)));
  }

  // 45. a row's updateContent re-heals its spacer synchronously (toggle path)
  {
    resetTrace();
    const prevTool = toolComp("t-b4", "self", ["", "› prev"]);
    const label = new MouseRegion(new Text("Thinking..."));
    let origCalls = 0;
    const container = { children: [new Spacer(), label], removeChild(c) { const i = container.children.indexOf(c); if (i >= 0) container.children.splice(i, 1); } };
    const row = {
      lastMessage: { role: "assistant", content: [{ type: "thinking", thinking: "x" }] },
      hiddenThinkingLabel: "T",
      setHiddenThinkingLabel() {},
      children: [container],
      contentContainer: container,
      updateContent() { origCalls++; container.children = [new Spacer(), label]; return "orig-result"; },
    };
    modW.captureWalkerTui({ children: [prevTool, row] });
    modW.wrappingPass(piW);
    check("pass drops initial spacer", container.children.length === 1, String(container.children.length));
    // Pi's toggle path rebuilds children (spacer returns); the shadow must
    // re-heal synchronously and preserve orig behavior.
    const ret = row.updateContent({}, true);
    check("orig updateContent still runs", origCalls === 1 && ret === "orig-result", `${origCalls}/${ret}`);
    check("spacer re-healed synchronously", container.children.length === 1 && container.children[0] === label, String(container.children.length));
    modW.unwrapAll();
    row.updateContent({}, true);
    check("unwrap restores updateContent", origCalls === 2 && container.children.length === 2, `${origCalls}/${container.children.length}`);
  }

  // 46. a scheduled pass runs right after capture (no 1s-tick wait)
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-sched" });
    read.renderCall(ctx.args, theme, ctx);
    const fake = toolComp("t-sched", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]), fake] });
    check("schedule exported", typeof modW.scheduleWrappingPass === "function", typeof modW.scheduleWrappingPass);
    modW.scheduleWrappingPass(piW);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    check("scheduled pass stripped", fake.render(100)[0] === "› read /a", JSON.stringify(fake.render(100)));
    check("schedule status live", /wrapped/.test(modW.wrapStatus()), modW.wrapStatus());
    modW.captureWalkerTui({ children: [] });
  }

  // 47. expanded thinking under tools loses its top spacer too
  {
    resetTrace();
    const prevTool = toolComp("t-b5", "self", ["", "› prev"]);
    const expanded = new MouseRegion(new Markdown("full expanded thinking"));
    const row = thinkingRow([new Spacer(), expanded]);
    modW.captureWalkerTui({ children: [prevTool, row] });
    const res = modW.wrappingPass(piW);
    check("expanded top spacer dropped", res.spacers === 1, JSON.stringify(res));
    check("expanded content kept", row.contentContainer.children.length === 1 && row.contentContainer.children[0] === expanded, String(row.contentContainer.children.length));
  }

  // 48. tools under expanded thinking stay glued (symmetric bottom seam)
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-exp" });
    read.renderCall(ctx.args, theme, ctx);
    const prev = thinkingRow([new Spacer(), new MouseRegion(new Markdown("expanded"))]);
    const fake = toolComp("t-exp", "self", ["", "› read /a"]);
    modW.captureWalkerTui({ children: [prev, fake] });
    modW.wrappingPass(piW);
    check("expanded label above glues", fake.render(100)[0] === "› read /a", JSON.stringify(fake.render(100)));
    modW.captureWalkerTui({ children: [] });
  }

  // 49. streaming relabel: the live row is already a collapsed block, never
  // the stock label or an inline text preview.
  {
    resetTrace();
    const msg = { role: "assistant", timestamp: 0, content: [{ type: "thinking", thinking: "x".repeat(500) }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    row.lastMessage = msg;
    row.hiddenThinkingLabel = "Thinking...";
    modW.captureWalkerTui({ children: [row] });
    check("streaming relabel exported", typeof modW.reconcileStreamingLabel === "function", typeof modW.reconcileStreamingLabel);
    modW.reconcileStreamingLabel(piW, msg, 2000);
    check("streaming label is a collapsed block", row.hiddenThinkingLabel !== "Thinking..." &&
      /(?:^|\s)[\u280b\u2819\u2839\u2838\u283c\u2834\u2826\u2827\u2807\u280f]1 thinking\b/.test(row.hiddenThinkingLabel) &&
      /2s\s*$/.test(row.hiddenThinkingLabel), row.hiddenThinkingLabel);
    check("streaming block hides the preview text", !row.hiddenThinkingLabel.includes("x"), row.hiddenThinkingLabel);
  }

  // 50. the elapsed time advances with the stream; updates are throttled but
  // never stuck, and the label stays a block (never a char preview).
  {
    resetTrace();
    const msg = { role: "assistant", timestamp: 0, content: [{ type: "thinking", thinking: "a".repeat(400) }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    row.lastMessage = msg;
    row.hiddenThinkingLabel = "";
    modW.captureWalkerTui({ children: [row] });
    modW.reconcileStreamingLabel(piW, msg, 5000);
    const first = row.hiddenThinkingLabel;
    // A delta inside the throttle window must not thrash the label.
    msg.content[0].thinking = "a".repeat(4000);
    modW.reconcileStreamingLabel(piW, msg, 5050);
    check("throttled delta keeps label", row.hiddenThinkingLabel === first, `${row.hiddenThinkingLabel} VS ${first}`);
    // Once the window passes, the elapsed time lands (smooth blocks).
    modW.reconcileStreamingLabel(piW, msg, 7000);
    check("throttle window releases", row.hiddenThinkingLabel !== first && /7s\s*$/.test(row.hiddenThinkingLabel), row.hiddenThinkingLabel);
  }

  // 51. no thinking text renders no region, so no label is written at all
  {
    resetTrace();
    const prose = { role: "assistant", content: [{ type: "text", text: "hello" }] };
    const empty = { role: "assistant", content: [{ type: "thinking", thinking: "   " }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    row.lastMessage = prose;
    row.hiddenThinkingLabel = "Thinking...";
    modW.captureWalkerTui({ children: [row] });
    modW.reconcileStreamingLabel(piW, prose, 9000);
    check("prose-only row keeps stock label", row.hiddenThinkingLabel === "Thinking...", row.hiddenThinkingLabel);
    row.lastMessage = empty;
    modW.reconcileStreamingLabel(piW, empty, 9200);
    check("blank thinking writes nothing", row.hiddenThinkingLabel === "Thinking...", row.hiddenThinkingLabel);
  }

  // 52. only the streaming row is touched; history rows keep their labels
  {
    resetTrace();
    const hist = { role: "assistant", content: [{ type: "thinking", thinking: "old thoughts here" }] };
    const live = { role: "assistant", timestamp: 0, content: [{ type: "thinking", thinking: "n".repeat(300) }] };
    const oldRow = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    oldRow.lastMessage = hist;
    oldRow.hiddenThinkingLabel = "OLD-LABEL";
    const liveRow = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    liveRow.lastMessage = live;
    liveRow.hiddenThinkingLabel = "Thinking...";
    modW.captureWalkerTui({ children: [oldRow, liveRow] });
    modW.reconcileStreamingLabel(piW, live, 12000);
    check("history row untouched", oldRow.hiddenThinkingLabel === "OLD-LABEL", oldRow.hiddenThinkingLabel);
    check("live row relabeled as a block", /12s\s*$/.test(liveRow.hiddenThinkingLabel) && !/ch/.test(liveRow.hiddenThinkingLabel), liveRow.hiddenThinkingLabel);
  }

  // 53. the settle pass still writes the final count after streaming
  {
    resetTrace();
    const msg = { role: "assistant", timestamp: 0, content: [{ type: "thinking", thinking: "z".repeat(300) }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    row.lastMessage = msg;
    row.hiddenThinkingLabel = "";
    modW.captureWalkerTui({ children: [row] });
    modW.reconcileStreamingLabel(piW, msg, 15000);
    const during = row.hiddenThinkingLabel;
    msg.content[0].thinking = "z".repeat(9000);
    msg.stopReason = "stop";
    msg.durationMs = 9000;
    // Streaming wrote labels without caching, so the settle pass recomputes.
    modW.reconcileThinkingLabels(piW);
    check("settle pass freezes the elapsed time", row.hiddenThinkingLabel !== during && /9s\s*$/.test(row.hiddenThinkingLabel), `${row.hiddenThinkingLabel} VS ${during}`);
  }

  // 54. message_start/message_update schedule a pass (row shadowed promptly)
  {
    resetTrace();
    const prevTool = toolComp("t-b9", "self", ["", "› prev"]);
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    modW.captureWalkerTui({ children: [prevTool, row] });
    const starts = piW.handlers.get("message_start") ?? [];
    for (const fn of starts) fn({ message: { role: "assistant", content: [] } }, { hasUI: false });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    check("message_start heals the fresh row", row.contentContainer.children.length === 1, String(row.contentContainer.children.length));
    // A later delta rebuilds the children (Pi path) INSIDE updateContent;
    // the installed row shadow heals it without a per-token tree walk.
    const live = { role: "assistant", content: [{ type: "thinking", thinking: "live text" }] };
    row.updateContent(live, true);
    for (const fn of piW.handlers.get("message_update") ?? []) fn({ message: live }, {});
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    check("update pass heals the rebuilt row", row.contentContainer.children.length === 1, String(row.contentContainer.children.length));
    modW.captureWalkerTui({ children: [] });
  }

  // 55. streaming rows are matched by their own isStreaming flag, not by
  // event identity (our handler can run before Pi updates the row, so the
  // row's message is one delta behind the event's)
  {
    resetTrace();
    const stale = { role: "assistant", timestamp: 0, content: [{ type: "thinking", thinking: "s".repeat(600) }] };
    const evt = { role: "assistant", content: [{ type: "thinking", thinking: "s".repeat(700) }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    row.lastMessage = stale;
    row.isStreaming = true;
    row.hiddenThinkingLabel = "Thinking...";
    modW.captureWalkerTui({ children: [row] });
    modW.reconcileStreamingLabel(piW, evt, 20000);
    check("stale-identity streaming row labeled as a block", row.hiddenThinkingLabel !== "Thinking..." &&
      /20s\s*$/.test(row.hiddenThinkingLabel) && !/ch/.test(row.hiddenThinkingLabel), row.hiddenThinkingLabel);
    check("label follows the row's own clock", /1 thinking\b/.test(row.hiddenThinkingLabel), row.hiddenThinkingLabel);
  }

  // 56. settled rows are never touched by the streaming path
  {
    resetTrace();
    const settled = { role: "assistant", content: [{ type: "thinking", thinking: "c".repeat(400) }] };
    const evt = { role: "assistant", content: [{ type: "thinking", thinking: "d".repeat(400) }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    row.lastMessage = settled;
    row.isStreaming = false;
    row.hiddenThinkingLabel = "SETTLED";
    modW.captureWalkerTui({ children: [row] });
    modW.reconcileStreamingLabel(piW, evt, 22000);
    check("settled row untouched", row.hiddenThinkingLabel === "SETTLED", row.hiddenThinkingLabel);
  }

  // 57. the deferred pass relabels any live row (post-UI-update ordering)
  {
    resetTrace();
    const msg = { role: "assistant", timestamp: 0, content: [{ type: "thinking", thinking: "p".repeat(800) }] };
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("Thinking..."))]);
    row.lastMessage = msg;
    row.isStreaming = true;
    row.hiddenThinkingLabel = "Thinking...";
    modW.captureWalkerTui({ children: [row] });
    modW.reconcileStreamingLabel(piW, undefined, 24000);
    check("no-arg pass labels live rows as a block", /24s\s*$/.test(row.hiddenThinkingLabel) && !/ch/.test(row.hiddenThinkingLabel), row.hiddenThinkingLabel);
    modW.captureWalkerTui({ children: [] });
  }

  // 58. end-to-end against Pi's REAL component: a streaming row renders our
  // preview, not the stock label (proves isStreaming + extraction line up)
  {
    const T0 = 1700000000000;
    await withDateNow(T0, async () => {
      resetTrace();
      const agent = await jiti.import("@earendil-works/pi-coding-agent");
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      const msg = { role: "assistant", timestamp: T0 - 2000, content: [{ type: "thinking", thinking: "real ".repeat(200) }] };
      row.updateContent(msg, true);
      modW.captureWalkerTui({ children: [row] });
      modW.reconcileStreamingLabel(piW, undefined, T0);
      const rendered = row.render(100).join("\n");
      check("real streaming row drops stock label", !rendered.includes("Thinking..."), rendered.slice(0, 80));
      check("real streaming row renders a collapsed block", /1 thinking\b/.test(rendered) && /2s\b/.test(rendered) && !/real/.test(rendered), rendered.slice(0, 120));
      // Settling turns the flag off: the streaming path must then leave it alone.
      row.updateContent(msg, false);
      row.setHiddenThinkingLabel("SETTLED");
      modW.reconcileStreamingLabel(piW, undefined, T0 + 2500);
      check("settled real row untouched", row.hiddenThinkingLabel === "SETTLED", String(row.hiddenThinkingLabel));
      modW.captureWalkerTui({ children: [] });
    });
  }

  // 59. wrap status distinguishes cumulative work from an idle last pass
  {
    resetTrace();
    const read = piW.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "t-tot" });
    read.renderCall(ctx.args, theme, ctx);
    const prevTool = toolComp("t-b10", "self", ["", "› prev"]);
    const fake = toolComp("t-tot", "self", ["", "› read /a"]);
    const row = thinkingRow([new Spacer(), new MouseRegion(new Text("T"))]);
    modW.captureWalkerTui({ children: [prevTool, fake, row] });
    const num = (text, re) => Number(re.exec(text)?.[1] ?? NaN);
    const before = modW.wrapStatus();
    const baseWrapped = num(before, /total (\d+) wrapped/);
    const baseSpacers = num(before, /total \d+ wrapped, (\d+) spacer/);
    modW.wrappingPass(piW);
    const first = modW.wrapStatus();
    // Second pass has nothing left to do; the report must still show the work
    // done, not just this pass's zeros (which read as "wrap is broken").
    modW.wrappingPass(piW);
    const second = modW.wrapStatus();
    check("pass tallies the work", num(first, /total (\d+) wrapped/) >= baseWrapped + 1 && /last pass 1 new/.test(first), first);
    check("pass tallies spacers", num(first, /total \d+ wrapped, (\d+) spacer/) >= baseSpacers + 1, first);
    check("idle pass still shows totals", num(second, /total (\d+) wrapped/) === num(first, /total (\d+) wrapped/) && /last pass 0 new/.test(second), second);
    check("idle pass names the already count", /1 already/.test(second), second);
    modW.captureWalkerTui({ children: [] });
  }

  // 60. expanding a self-shell tool (edit) shows its result, byte-identical
  // to a real ToolExecutionComponent (the diff lives in the RESULT renderer,
  // so dropping it leaves a header with no body)
  {
    resetTrace();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    agent.initTheme("light");
    const themeMod = await jiti.import(
      path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"),
    );
    const realTheme = themeMod.loadThemeFromPath(
      path.join(PI, "dist", "modes", "interactive", "theme", "light.json"),
      "truecolor",
    );
    const edit = piW.tools.get("edit");
    // A real file, because edit's renderCall kicks off a disk-based preview.
    const tmpFile = path.join(fs.mkdtempSync(path.join(require("node:os").tmpdir(), "collapse-edit-")), "notes.txt");
    fs.writeFileSync(tmpFile, "alpha line\n");
    const args = { path: tmpFile, oldText: "alpha line", newText: "beta line" };
    // The diff edit actually renders comes from details.diff, applied by
    // renderResult into the CALL component's state.
    const result = {
      content: [{ type: "text", text: "Successfully edited " + tmpFile }],
      details: { diff: "-alpha line\n+beta line", firstChangedLine: 1 },
    };
    const { ctx } = callContext({ args, toolCallId: "t-edit" });
    edit.renderCall(args, realTheme, ctx);
    edit.renderResult(result, { expanded: false, isPartial: false }, realTheme, { ...ctx, lastComponent: undefined });
    const rest = edit.renderCall(args, realTheme, ctx).render(100);
    check("edit rest is header", rest.length === 1 && rest[0].includes("▸"), JSON.stringify(rest));
    openRun(edit.renderCall(args, realTheme, ctx));
    const row = edit.renderCall(args, realTheme, ctx).children[1];
    row.onMouse({ type: "click", button: "left" });
    const opened = edit.renderCall(args, realTheme, ctx).render(100);
    const stock = (() => {
      const c = new agent.ToolExecutionComponent(
        "edit", "stockE", args, { showImages: true, imageWidthCells: 60 },
        agent.createEditToolDefinition(path.dirname(tmpFile)), { requestRender() {} }, path.dirname(tmpFile),
      );
      c.setExpanded(false);
      c.markExecutionStarted();
      c.setArgsComplete();
      c.updateResult(result, false);
      return c.render(100).slice(1);
    })();
    const joined = opened.join("\n");
    check("edit expanded shows the change", /beta/.test(joined), joined.slice(0, 200));
    const firstDiff = opened.slice(1, 1 + stock.length).findIndex((line, i) => line !== stock[i]);
    check("edit expanded matches stock", JSON.stringify(opened.slice(1, 1 + stock.length)) === JSON.stringify(stock), `line ${firstDiff}: ${JSON.stringify(opened[1 + firstDiff])} VS ${JSON.stringify(stock[firstDiff])}`);

    // ctrl+o (Pi expanded) must hold the same line, at the deeper cell.
    const ctxX = { ...callContext({ args, toolCallId: "t-edit-x", expanded: true }).ctx };
    edit.renderCall(args, realTheme, ctxX);
    edit.renderResult(result, { expanded: true, isPartial: false }, realTheme, { ...ctxX, lastComponent: undefined });
    openRun(edit.renderCall(args, realTheme, ctxX));
    edit.renderCall(args, realTheme, ctxX).children[1].onMouse({ type: "click", button: "left" });
    const openedX = edit.renderCall(args, realTheme, ctxX).render(100);
    const stockX = (() => {
      const c = new agent.ToolExecutionComponent(
        "edit", "stockX", args, { showImages: true, imageWidthCells: 60 },
        agent.createEditToolDefinition(path.dirname(tmpFile)), { requestRender() {} }, path.dirname(tmpFile),
      );
      c.setExpanded(true);
      c.markExecutionStarted();
      c.setArgsComplete();
      c.updateResult(result, false);
      return c.render(100).slice(1);
    })();
    check("edit deep cell shows the change", /beta/.test(openedX.join("\n")), openedX.join("\n").slice(0, 200));
    const xDiff = openedX.slice(1, 1 + stockX.length).findIndex((l, i) => l !== stockX[i]);
    check("edit deep cell matches stock", JSON.stringify(openedX.slice(1, 1 + stockX.length)) === JSON.stringify(stockX), `line ${xDiff}: ${JSON.stringify(openedX[1 + xDiff])} VS ${JSON.stringify(stockX[xDiff])}`);
  }

  // 61. generalization matrix: EVERY builtin opens byte-identical to stock
  // at both depths (default-shell box path and self-shell compose path)
  {
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    agent.initTheme("light");
    const themeMod = await jiti.import(
      path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"),
    );
    const realTheme = themeMod.loadThemeFromPath(
      path.join(PI, "dist", "modes", "interactive", "theme", "light.json"),
      "truecolor",
    );
    const cwd = "/repo";
    const text = (body) => ({ content: [{ type: "text", text: body }], details: {} });
    const cases = [
      ["read", { path: "/repo/a.txt", offset: 1, limit: 3 }, text("one\ntwo\nthree")],
      ["bash", { command: "ls -la" }, text("total 0\ndrwxr-xr-x  2 me me 4096 .")],
      ["powershell", { command: "Get-ChildItem" }, text("Name\n----")],
      ["write", { path: "/repo/b.txt", content: "hello" }, text("Wrote /repo/b.txt")],
      ["grep", { pattern: "alpha", path: "/repo" }, text("a.txt:1:alpha")],
      ["find", { pattern: "**/*.ts", path: "/repo" }, text("src/a.ts\nsrc/b.ts")],
      ["ls", { path: "/repo" }, text("a.txt\nb.txt")],
    ];
    const factories = {
      read: agent.createReadToolDefinition, bash: agent.createBashToolDefinition,
      powershell: agent.createPowerShellToolDefinition, write: agent.createWriteToolDefinition,
      grep: agent.createGrepToolDefinition, find: agent.createFindToolDefinition,
      ls: agent.createLsToolDefinition,
    };
    for (const [name, args, result] of cases) {
      for (const expanded of [false, true]) {
        resetTrace();
        const tool = piW.tools.get(name);
        const { ctx } = callContext({ args, toolCallId: `card-${name}-${expanded}`, expanded });
        tool.renderCall(args, realTheme, ctx);
        tool.renderResult(result, { expanded, isPartial: false }, realTheme, { ...ctx, lastComponent: undefined });
        const rest = tool.renderCall(args, realTheme, ctx);
        if (!rest.children?.[0]?.onMouse) {
          check(`${name} matrix row exists (${expanded ? "deep" : "shallow"})`, false, "no clickable row");
          continue;
        }
        openRun(rest);
        tool.renderCall(args, realTheme, ctx).children[1].onMouse({ type: "click", button: "left" });
        const ours = tool.renderCall(args, realTheme, ctx).render(100);
        const stockComp = new agent.ToolExecutionComponent(
          name, `stock-${name}-${expanded}`, args, { showImages: true, imageWidthCells: 60 },
          factories[name](cwd), { requestRender() {} }, cwd,
        );
        stockComp.setExpanded(expanded);
        stockComp.markExecutionStarted();
        stockComp.setArgsComplete();
        stockComp.updateResult(result, false);
        const stock = stockComp.render(100).slice(1);
        const at = ours.slice(1, 1 + stock.length).findIndex((line, i) => line !== stock[i]);
        check(
          `${name} opens like stock (${expanded ? "deep" : "shallow"})`,
          ours.length === stock.length + 2 && JSON.stringify(ours.slice(1, 1 + stock.length)) === JSON.stringify(stock),
          `line ${at}: ${JSON.stringify(ours[1 + at])} VS ${JSON.stringify(stock[at])}`,
        );
      }
    }
  }

  // 62. opt-in tools are covered too: a self-shell custom definition whose
  // result renderer stakes the body into the CALL component (the edit
  // pattern) still opens correctly, because the opened row always runs both.
  {
    resetTrace();
    const tui = await jiti.import("@earendil-works/pi-tui");
    const wrap = globalThis.__collapseWrapTool;
    check("wrap slot available for custom tools", typeof wrap === "function", typeof wrap);
    const custom = {
      name: "custom_stateful",
      parameters: {},
      async execute() { return "ran"; },
      renderShell: "self",
      renderCall(_args, theme, context) {
        const box = context.state.customBox ?? new tui.Container();
        context.state.customBox = box;
        box.clear();
        box.addChild(new tui.Text(theme.bold("custom header"), 0, 0));
        return box;
      },
      renderResult(result, _options, theme, context) {
        // Mutates the call component, returns an empty container - exactly
        // how edit delivers its diff.
        const box = context.state.customBox;
        if (box) {
          box.clear();
          box.addChild(new tui.Text(theme.bold("custom header"), 0, 0));
          box.addChild(new tui.Text(`body: ${result.details.body}`, 0, 0));
        }
        return new tui.Container();
      },
    };
    const wrapped = wrap(custom);
    const args = { anything: 1 };
    const result = { content: [{ type: "text", text: "ok" }], details: { body: "PAYLOAD" } };
    const { ctx } = callContext({ args, toolCallId: "t-custom", name: "custom_stateful" });
    wrapped.renderCall(args, theme, ctx);
    wrapped.renderResult(result, { expanded: false, isPartial: false }, theme, { ...ctx, lastComponent: undefined });
    const rest = wrapped.renderCall(args, theme, ctx);
    check("custom row rests as header", rest.render(100).length === 1, JSON.stringify(rest.render(100)));
    openRun(rest);
    wrapped.renderCall(args, theme, ctx).children[1].onMouse({ type: "click", button: "left" });
    const opened = wrapped.renderCall(args, theme, ctx).render(100).join("\n");
    check("custom opened shows header", /custom header/.test(opened), opened.slice(0, 160));
    check("custom opened shows result-injected body", /PAYLOAD/.test(opened), opened.slice(0, 160));
  }

  // 63. the count streams: partial results re-run renderResult and the row
  // repaints with the new size (Pi sends tool_execution_update ->
  // updateResult(partial, isPartial: true))
  {
    resetTrace();
    const bash = piW.tools.get("bash");
    const { ctx } = callContext({ args: { command: "seq 1 100" }, toolCallId: "t-stream" });
    bash.renderCall(ctx.args, theme, ctx);
    const partial = (chars, isPartial) =>
      bash.renderResult(
        { content: [{ type: "text", text: "x".repeat(chars) }], details: {} },
        { expanded: false, isPartial },
        theme,
        { ...ctx, lastComponent: undefined },
      );
    partial(120, true);
    openRun(bash.renderCall(ctx.args, theme, ctx));
    const during = bash.renderCall(ctx.args, theme, ctx).render(80).join("");
    check("partial output shows a count", /0\.1k/.test(during), during);
    const spinning = bash.renderCall(ctx.args, theme, { ...ctx, isPartial: true }).render(80);
    check("live row spins the wheel in column 1", /^<accent>[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]<\/>/.test(spinning[1]), spinning[1].slice(0, 120));
    partial(2500, true);
    const grown = bash.renderCall(ctx.args, theme, ctx).render(80).join("");
    check("count grows while output streams", /2\.5k/.test(grown), grown);
    const liveRow = bash.renderCall(ctx.args, theme, { ...ctx, isPartial: true }).render(80);
    check("streaming row stays live (wheel in column 1, dim count)", /^<accent>[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]<\/>/.test(liveRow[1]) && /<dim>2\.5k<\/>/.test(liveRow[1]), liveRow[1].slice(0, 160));
    partial(4200, false);
    const settled = bash.renderCall(ctx.args, theme, ctx).render(80).join("");
    check("final count lands", /4\.2k/.test(settled), settled);
    check("settled row parks the wheel", !/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(settled), settled.slice(0, 120));
    const restLines = bash.renderCall(ctx.args, theme, ctx).render(80);
    check("row stays one line", restLines.length === 3 && /4\.2k/.test(restLines[1]), JSON.stringify(restLines));
  }

  // 64. formatting hierarchy: BOLD = identity (tool / command), PLAIN = the
  // one specific thing (file name, pattern), DIM = everything else
  // (prefix, dirs, ranges, timeouts, sizes, generic summaries)
  {
    const row = (name, args, state = {}) => {
      resetTrace();
      const tool = piW.tools.get(name);
      const { ctx } = callContext({ args, toolCallId: `fmt-${name}`, state });
      const c = { ...ctx, state };
      openRun(tool.renderCall(ctx.args, theme, c));
      return tool.renderCall(ctx.args, theme, c).render(100)[1];
    };
    // dim prefix on every row
    for (const [name, args] of [
      ["read", { path: "/a/b.txt" }], ["bash", { command: "ls -la" }],
      ["grep", { pattern: "x", path: "/a" }], ["ls", { path: "/a" }],
    ]) {
      check(`${name} carries the rail`, plainText(row(name, args)).startsWith("▏") && plainText(row(name, args))[1] !== " ", row(name, args));
    }
    // tool head carries accent + bold
    for (const [name, args, head] of [
      ["read", { path: "/a/b.txt" }, "<b:accent>read </b>"],
      ["edit", { path: "/a/b.txt" }, "<b:accent>edit </b>"],
      ["write", { path: "/a/b.txt" }, "<b:accent>write </b>"],
      ["grep", { pattern: "x", path: "/a" }, "<b:accent>grep </b>"],
      ["find", { pattern: "*.ts", path: "/a" }, "<b:accent>find </b>"],
      ["ls", { path: "/a" }, "<b:accent>ls </b>"],
    ]) {
      check(`${name} head accent+bold`, row(name, args).includes(head), row(name, args));
    }
    // the specific target stays PLAIN: not bold, not dim
    check("edit base plain", row("edit", { path: "/a/b.txt" }).includes("</>b.txt") && !row("edit", { path: "/a/b.txt" }).includes("<b>b.txt"), row("edit", { path: "/a/b.txt" }));
    check("write base plain", row("write", { path: "/a/b.txt" }).includes("</>b.txt"), row("write", { path: "/a/b.txt" }));
    check("grep pattern plain", !row("grep", { pattern: "needle", path: "/a" }).includes("<b>needle"), row("grep", { pattern: "needle", path: "/a" }));
    // everything else dim: dir, range, timeout, size, generic summary
    check("read dir dim", row("read", { path: "/a/b.txt" }).includes("<dim>/a/</>"), row("read", { path: "/a/b.txt" }));
    check("read range dim", row("read", { path: "/a/b.txt", offset: 5, limit: 6 }).includes("<dim>:5-10</>"), row("read", { path: "/a/b.txt", offset: 5, limit: 6 }));
    check("bash timeout dim", row("bash", { command: "ls", timeout: 25 }).includes("<dim> (timeout 25s)</>"), row("bash", { command: "ls", timeout: 25 }));
    check("size dim", row("bash", { command: "ls" }, { count: 1200 }).includes("<dim>1.2k</>"), row("bash", { command: "ls" }, { count: 1200 }));
    check("short size uses k units", row("bash", { command: "ls" }, { count: 500 }).includes("<dim>0.5k</>"), row("bash", { command: "ls" }, { count: 500 }));
    check("tiny size uses k units", row("bash", { command: "ls" }, { count: 42 }).includes("<dim>0.0k</>"), row("bash", { command: "ls" }, { count: 42 }));
    const custom = globalThis.__collapseWrapTool;
    const wrapped = custom({ name: "mcp_thing", parameters: {}, async execute() {} });
    const { ctx: cctx } = callContext({ args: { query: "find the thing" }, toolCallId: "fmt-custom" });
    const cargs = { ...cctx, args: { query: "find the thing" } };
    openRun(wrapped.renderCall(cctx.args, theme, cargs));
    const customRow = wrapped.renderCall(cctx.args, theme, cargs).render(100)[1];
    check("generic primary plain", customRow.includes("find the thing") && !customRow.includes("<dim>find the thing"), customRow);
    const { ctx: pctx } = callContext({ args: { query: "find the thing", limit: 5 }, toolCallId: "fmt-pair" });
    const pargs = { ...pctx, args: { query: "find the thing", limit: 5 } };
    openRun(wrapped.renderCall(pctx.args, theme, pargs));
    const pairRow = wrapped.renderCall(pctx.args, theme, pargs).render(100)[1];
    check("generic pairs dim", pairRow.includes("<dim>limit=5</>"), pairRow);
  }

  // 65. bash token grammar: prompt accent, command words bold, path leaves
  // plain, syntax/flags/numbers/dirs dim.
  {
    const row = (name, args) => {
      resetTrace();
      const tool = piW.tools.get(name);
      const { ctx } = callContext({ args, toolCallId: `bash-${name}-${args.command ?? ""}` });
      const c = { ...ctx, args };
      openRun(tool.renderCall(ctx.args, theme, c));
      return tool.renderCall(ctx.args, theme, c).render(400)[1];
    };
    const A = "<dim>▏</><b:accent>$</b>";
    const PS = "<dim>▏</><b:accent>PS></b>";
    check(
      "bash chain styles each part",
      row("bash", { command: "cd /path/to/thing && cat > /tmp/real/thing | tail -n 3" }) ===
        `${A} <b>cd</b> <dim>/path/to/</>thing <dim>&&</> <b>cat</b> <dim>></> <dim>/tmp/real/</>thing <dim>|</> <b>tail</b> <dim>-n</> <dim>3</>`,
      row("bash", { command: "cd /path/to/thing && cat > /tmp/real/thing | tail -n 3" }),
    );
    check(
      "bash args stay plain, flags dim",
      row("bash", { command: "npm test -- --watch=false" }) === `${A} <b>npm</b> test <dim>--</> <dim>--watch=false</>`,
      row("bash", { command: "npm test -- --watch=false" }),
    );
    check(
      "bash assignment name accent, value dim",
      row("bash", { command: "PIN=/x ls /y" }) === `${A} <b:accent>PIN</b><dim>=/x</> <b>ls</b> <dim>/</>y`,
      row("bash", { command: "PIN=/x ls /y" }),
    );
    check(
      "bash quoted argument keeps quotes dim",
      row("bash", { command: 'echo "hello world" > /tmp/out/thing.txt' }) ===
        `${A} <b>echo</b> <dim>"</>hello world<dim>"</> <dim>></> <dim>/tmp/out/</>thing.txt`,
      row("bash", { command: 'echo "hello world" > /tmp/out/thing.txt' }),
    );
    check(
      "bash url stays one plain token",
      row("bash", { command: "curl https://api.example.com/v1/x" }) === `${A} <b>curl</b> https://api.example.com/v1/x`,
      row("bash", { command: "curl https://api.example.com/v1/x" }),
    );
    check(
      "bash redirect fd and target",
      row("bash", { command: "make 2>/dev/null" }) === `${A} <b>make</b> <dim>2></><dim>/dev/</>null`,
      row("bash", { command: "make 2>/dev/null" }),
    );
    check(
      "powershell prompt and pipeline",
      row("powershell", { command: "Get-ChildItem | Select-Object Name" }) ===
        `${PS} <b>Get-ChildItem</b> <dim>|</> <b>Select-Object</b> Name`,
      row("powershell", { command: "Get-ChildItem | Select-Object Name" }),
    );
    check("bash empty command dim ellipsis", row("bash", { command: "   " }) === `${A} <dim>…</>` , row("bash", { command: "   " }));
    check("bash keeps timeout hint dim", row("bash", { command: "ls", timeout: 25 }).endsWith("<dim> (timeout 25s)</>"), row("bash", { command: "ls", timeout: 25 }));
  }

  // 66. resize relabels: a label built for a wider terminal must be rebuilt
  // when the terminal narrows, otherwise Text word-wraps the count.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const handlers = new Map();
    const piL = {
      registerTool: () => {},
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piL);
    const widgets = new Map();
    const ui = { setWidget: (k, f) => widgets.set(k, f), setHiddenThinkingLabel: () => { throw new Error("global setter must not be called"); } };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    const message = { role: "assistant", content: [{ type: "thinking", thinking: "word ".repeat(400) }] };
    const row = {
      lastMessage: message,
      hiddenThinkingLabel: "Thinking...",
      updateContent() {},
      setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    };
    for (const factory of widgets.values()) factory({ children: [row] }, {});
    const columns = preserveColumns();
    const setColumns = (value) => columns.set(value);
    const visibleLen = (label) => label.replace(/\x1b\[[0-9;]*m/g, "").length;
    try {
      setColumns(120);
      await handlers.get("message_end")[0]({ message }, { hasUI: true, ui });
      const wide = row.hiddenThinkingLabel;
      check("wide label sized to terminal", visibleLen(wide) === 117, `${visibleLen(wide)}`);
      setColumns(80);
      await handlers.get("message_end")[0]({ message }, { hasUI: true, ui });
      const narrow = row.hiddenThinkingLabel;
      check("resize rebuilds label", visibleLen(narrow) === 77, `${visibleLen(narrow)} vs ${visibleLen(wide)}`);
      check("resize keeps the count", narrow.endsWith("\x1b[23;23m2.0k"), JSON.stringify(narrow.slice(-20)));
    } finally {
      columns.restore();
    }
  }

  // 67. one width source: the thinking label is sized from
  // process.stdout.columns, so tool counts must end on that same column even
  // when the row is rendered one column narrower (Pi's chat does that).
  {
    const logicLib = await jiti.import(path.join(HERE, "logic.ts"));
    const tuiLib = await jiti.import("@earendil-works/pi-tui");
    // Own activation per pad: the shared-trace owner decides which instance
    // renders, and the row's pad comes from the same settings the label uses.
    const activation = async (pad) => {
      const mod = await reuseIndex();
      const pi = { registerTool: (t) => pi.tools.set(t.name, t), tools: new Map(), registerCommand: () => {}, on: () => {},
        getSettings: () => ({ outputPad: pad, hideThinkingBlock: true }) };
      (mod.default ?? mod)(pi);
      return { pi, reset: mod.resetTraceState ?? (() => {}) };
    };
    const columns = preserveColumns();
    const setColumns = (value) => columns.set(value);
    const end = (line) => plainText(line).replace(/\s+$/, "").length;
    const labelEnd = (cols, pad) => {
      const label = logicLib.thinkingLabelForWidth("word ".repeat(400), cols, pad);
      return pad + plainText(label).length;
    };
    try {
      for (const pad of [1, 0]) {
        const { pi: piE, reset: resetE } = await activation(pad);
        for (const [cols, renderWidth] of [[100, 100], [100, 99], [80, 80], [80, 79]]) {
        setColumns(cols);
        resetE();
        const tool = piE.tools.get("bash");
        const { ctx } = callContext({ args: { command: "ls" }, toolCallId: `edge-${cols}-${renderWidth}-${pad}`, state: { count: 5300 } });
        const c = { ...ctx, args: { command: "ls" } };
        openRun(tool.renderCall(ctx.args, ansiTheme, c));
        const line = tool.renderCall(ctx.args, ansiTheme, c).render(renderWidth)[1];
        const expected = labelEnd(cols, pad);
        check(
          `count column matches thinking at cols=${cols} render=${renderWidth} pad=${pad}`,
          end(line) === expected,
          `tool ends ${end(line)}, label ends ${expected}, line width ${tuiLib.visibleWidth(line)} vs ${renderWidth}`,
        );
        check(`row fits render width at cols=${cols} render=${renderWidth} pad=${pad}`, tuiLib.visibleWidth(line) <= renderWidth, `${tuiLib.visibleWidth(line)} > ${renderWidth}`);
        }
      }
    } finally {
      columns.restore();
    }
  }


// ---------------------------------------------------------------------------
// 68. The run rail: column 1 marks a tool run without moving the content.
// ---------------------------------------------------------------------------
{
  const RAIL = "▏";
  const rowsLib = await loadRows("ts");
  const tuiLib = await jiti.import("@earendil-works/pi-tui");
  const { CollapsedLine } = rowsLib;
  check("rows.ts exports CollapsedLine", typeof CollapsedLine === "function");

  const columns = preserveColumns();
  columns.set(60);
  try {
  // Real escapes for width math: marker tags would count as visible text.
  const LEFT = ansiTheme.fg("accent", "$ ls");
  const RIGHT = ansiTheme.fg("dim", "1.0k");
  const line = (opts) => new CollapsedLine(LEFT, RIGHT, opts.pad ?? 1, ansiTheme, opts.live ?? false).render(60)[0];
  const dimRail = ansiTheme.fg("dim", RAIL);

  const tool = line({});
  check("tool row opens with the dim rail", tool.startsWith(dimRail), JSON.stringify(tool.slice(0, 24)));
  check("rail is one cell and content starts on column 2",
    tuiLib.visibleWidth(tool.slice(0, tool.indexOf("$"))) === 1 && plainText(tool).indexOf("$") === 1,
    JSON.stringify(plainText(tool).slice(0, 8)));
  check("rail keeps the row at the label column", tuiLib.visibleWidth(tool) === 58 && 58 <= 60, `${tuiLib.visibleWidth(tool)}`);
  check("count still ends one column inside the edge",
    plainText(tool).replace(/\s+$/, "").length === 58, `${plainText(tool).replace(/\s+$/, "").length}`);


  const noPad = line({ pad: 0 });
  check("no pad: no rail, content on column 1", !plainText(noPad).includes(RAIL) && plainText(noPad).startsWith("$"), JSON.stringify(plainText(noPad).slice(0, 6)));

  const plainRow = new CollapsedLine("<accent>$</><b>ls</b>", "<dim>1.0k</>", 1).render(60)[0];
  check("theme-less row still gets the rail glyph", plainText(plainRow).startsWith(RAIL));
  } finally {
    columns.restore();
  }
}


// ---------------------------------------------------------------------------
// 69. Thinking rows carry the same rail, by replacing Pi's pad cell.
// ---------------------------------------------------------------------------
{
  const labelsLib = await loadLabels();
  const tuiLib = await jiti.import("@earendil-works/pi-tui");
  const logicLib69 = await jiti.import(path.join(HERE, "logic.js"));
  check("labels.ts exports the row-rail installer", typeof labelsLib.installRowRail === "function");

  // Pi's Text: pad spaces, then the italic+fg styled label, padded to width.
  const STYLE = "\x1b[3m\x1b[38;5;240m";
  const RESET = "\x1b[0m";
  const text = "weigh the options ".repeat(40);
  const rowOf = (opts = {}) => {
    const row = {
      lastMessage: { role: "assistant", content: opts.content ?? [{ type: "thinking", thinking: text }] },
      hiddenThinkingLabel: "",
      renderLabel: undefined,
      isStreaming: false,
      outputPad: opts.pad ?? 1,
      setHiddenThinkingLabel(label) { row.hiddenThinkingLabel = label; },
      updateContent() {},
      render(width) {
        const label = row.renderLabel ?? row.hiddenThinkingLabel;
        // Pi writes OSC 133 marks around parts; the label row carries them.
        const line = "\x1b]133;B\x07\x1b]133;C\x07" + " ".repeat(row.outputPad) + STYLE + label + RESET;
        const bare = label.replace("\x1b[23;23m", "");
        const same = " ".repeat(row.outputPad) + STYLE + bare + RESET;
        const padTo = (text) => text + " ".repeat(Math.max(0, width - tuiLib.visibleWidth(text)));
        // A lookalike with the same VISIBLE text but without the label's own
        // escape is a different line; only the label may be railed.
        const lookalike = padTo(same);
        return opts.lookalikeFirst
          ? [" plain prose line", lookalike, padTo(line)]
          : [" plain prose line", padTo(line), lookalike];
      },
    };
    return row;
  };

  const columns = preserveColumns();
  columns.set(100);
  try {
  const pi = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
  const fresh = async (rows) => {
    const module = await loadLabels();
    module.captureWalkerTui({ children: rows });
    return module;
  };

  {
    const row = rowOf();
    const module = await fresh([row]);
    module.reconcileThinkingLabels(pi);
    check("walker labeled the row", row.hiddenThinkingLabel.length > 0, JSON.stringify(row.hiddenThinkingLabel));
    const lines = row.render(100);
    const visible = plainText(lines[1]);
    check("thinking row opens with the rail", visible.startsWith("▏"), JSON.stringify(visible.slice(0, 6)));
    check("rail sits on column 1, label still starts on column 2",
      tuiLib.visibleWidth(lines[1].slice(0, lines[1].indexOf("w"))) === 1 && visible.indexOf("w") === 1,
      JSON.stringify(visible.slice(0, 6)));
    check("OSC marks survive the rail", lines[1].includes("\x1b]133;B\x07\x1b]133;C\x07".slice(0, 7)) && lines[1].indexOf("\x1b]133;C\x07") < lines[1].indexOf("▏"), JSON.stringify(lines[1].slice(0, 20)));
    check("rail reuses the row's own style", lines[1].includes(STYLE + "▏" + RESET + STYLE), JSON.stringify(lines[1].slice(0, 40)));
    check("thinking row keeps its width", tuiLib.visibleWidth(lines[1]) === 100, `${tuiLib.visibleWidth(lines[1])}`);
    check("thinking count still ends on the label column", visible.trimEnd().length === 98, `${visible.trimEnd().length}`);
    check("prose lines are untouched", lines[0] === " plain prose line", JSON.stringify(lines[0]));
    check("only the label line is railed", !plainText(lines[2]).includes("▏") && plainText(lines[2]).trimEnd().length === 98, JSON.stringify(plainText(lines[2]).slice(0, 8)));
  }

  {
    // Prose that repeats the preview verbatim is not the label row: the
    // label carries its own escape (italic-off), a copy does not.
    const row = rowOf({ lookalikeFirst: true });
    const module = await fresh([row]);
    module.reconcileThinkingLabels(pi);
    const lines = row.render(100);
    check("lookalike with the same visible text is not railed", !plainText(lines[1]).includes("▏"), JSON.stringify(plainText(lines[1]).slice(0, 8)));
    check("the real label is still railed after it", plainText(lines[2]).startsWith("▏"), JSON.stringify(plainText(lines[2]).slice(0, 6)));
  }

  {
    const row = rowOf();
    const module = await fresh([row]);
    module.reconcileThinkingLabels(pi);
    module.reconcileThinkingLabels(pi);
    check("second pass keeps one rail", plainText(row.render(100)[1]).split("▏").length === 2, JSON.stringify(plainText(row.render(100)[1]).slice(0, 8)));
  }

  {
    // A message with thinking -> prose -> thinking renders two hidden-label
    // lines; Pi repeats the same label on both. Rail every one.
    const multi = {
      lastMessage: {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "first thought" },
          { type: "text", text: "visible prose" },
          { type: "thinking", thinking: "second thought" },
        ],
      },
      hiddenThinkingLabel: "",
      isStreaming: false,
      outputPad: 1,
      contentContainer: { children: [] },
      setHiddenThinkingLabel(label) { multi.hiddenThinkingLabel = label; },
      updateContent() {},
      render() {
        const labelLine = " " + STYLE + multi.hiddenThinkingLabel + RESET;
        return ["", labelLine, labelLine];
      },
    };
    const module = await fresh([multi]);
    module.reconcileThinkingLabels(pi);
    const lines = multi.render(100);
    check("both hidden-label lines get the rail",
      plainText(lines[1]).startsWith("▏") && plainText(lines[2]).startsWith("▏"),
      JSON.stringify(lines.map(plainText)));
  }

  {
    // Resuming an already-complete thinking row must not read its message
    // AGE as the thinking duration (45m-old message showed `45m0s`).
    const oldMessage = {
      role: "assistant",
      stopReason: "stop",
      timestamp: 1700000000000 - 45 * 60 * 1000,
      content: [{ type: "thinking", thinking: "an old thought" }],
    };
    const oldRow = {
      lastMessage: oldMessage,
      hiddenThinkingLabel: "",
      isStreaming: false,
      outputPad: 1,
      contentContainer: { children: [] },
      setHiddenThinkingLabel(label) { oldRow.hiddenThinkingLabel = label; },
      updateContent() {},
      render() { return ["", " " + STYLE + oldRow.hiddenThinkingLabel + RESET]; },
    };
    const module = await fresh([oldRow]);
    module.setStandaloneThinking(oldMessage, true);
    module.reconcileThinkingLabels(pi);
    const lines = oldRow.render(100);
    check("resumed completed thinking shows no message age",
      !lines.join("").includes("45m") && lines.join("").includes("thinking"),
      JSON.stringify(lines.map(plainText)));
  }

  {
    // pad 2: rail in the first cell, one pad cell left, label on column 3.
    const row = rowOf({ pad: 2 });
    const module = await fresh([row]);
    module.reconcileThinkingLabels({ getSettings: () => ({ outputPad: 2, hideThinkingBlock: true }) });
    const line = row.render(100)[1];
    const text = plainText(line);
    check("pad 2 rails the first cell only", text.startsWith("▏ w") && tuiLib.visibleWidth(line) === 100, JSON.stringify(text.slice(0, 8)));
  }

  {
    const row = rowOf();
    const module = await fresh([row]);
    module.reconcileThinkingLabels(pi);
    const label = row.hiddenThinkingLabel;
    row.renderLabel = "a different label";
    check("mismatched line falls back to stock",
      !plainText(row.render(100)[1]).includes("▏") && row.render(100)[1].includes("a different label"),
      JSON.stringify(plainText(row.render(100)[1]).slice(0, 8)));
    row.renderLabel = undefined;
    row.hiddenThinkingLabel = label;
  }

  {
    // Toggling thinking visible must drop the rail on the next render.
    const settings = { outputPad: 1, hideThinkingBlock: true };
    const livePi = { getSettings: () => settings };
    const row = rowOf();
    const module = await fresh([row]);
    module.reconcileThinkingLabels(livePi);
    check("hidden thinking has the rail", plainText(row.render(100)[1]).startsWith("▏"), JSON.stringify(plainText(row.render(100)[1]).slice(0, 6)));
    settings.hideThinkingBlock = false;
    check("visible thinking has no rail", !plainText(row.render(100)[1]).includes("▏"), JSON.stringify(plainText(row.render(100)[1]).slice(0, 8)));
  }

  {
    const row = rowOf({ pad: 0 });
    const module = await fresh([row]);
    row.hiddenThinkingLabel = "some label";
    module.installRowRail(row, { getSettings: () => ({ outputPad: 0, hideThinkingBlock: true }) });
    check("pad 0 keeps the stock row", !plainText(row.render(100)[1]).includes("▏"), JSON.stringify(plainText(row.render(100)[1]).slice(0, 8)));
  }

  {
    // Streaming: the shadow reads the label live, and the pad cell spins
    // the wheel while the row is still being appended to (r85: the rail
    // returns once the row settles).
    const row = rowOf();
    const module = await fresh([row]);
    row.isStreaming = true;
    module.reconcileStreamingLabel(pi, undefined, 1700000000000 + 1000);
    check("streaming row is labeled", row.hiddenThinkingLabel.length > 0, JSON.stringify(row.hiddenThinkingLabel));
    const first = plainText(row.render(100)[1]);
    check("streaming row spins the wheel", logicLib69.WHEEL_FRAMES.some((f) => first.trimStart().startsWith(f)), JSON.stringify(first.slice(0, 6)));
  }

  } finally {
    columns.restore();
  }
}


// ---------------------------------------------------------------------------
// 70. A resize relabels in the frame it lands, without rebuilding the message.
// ---------------------------------------------------------------------------
{
  const labelsLib = await loadLabels();
  const tuiLib = await jiti.import("@earendil-works/pi-tui");
  const logicLib = await jiti.import(path.join(HERE, "logic.ts"));
  const STYLE = "\x1b[3m\x1b[38;5;240m";
  const RESET = "\x1b[0m";
  const text = "weigh the options ".repeat(200);

  // Pi's row: contentContainer -> MouseRegion -> Text(label). The double
  // rebuilds its label Texts only through Pi's setter, which is what a
  // resize must not have to do.
  const rowOf = (opts = {}) => {
    const spy = { updates: 0, sets: 0, writes: 0 };
    const texts = [];
    const children = [{ child: { render: () => ["prose"] } }]; // a prose child
    for (let i = 0; i < (opts.runs ?? 1); i++) {
      const node = {
        text: STYLE + "Thinking..." + RESET,
        setText(next) { this.text = next; spy.writes++; },
      };
      texts.push(node);
      children.push({ child: node });
    }
    const row = {
      lastMessage: { role: "assistant", content: [{ type: "thinking", thinking: text }] },
      hiddenThinkingLabel: "Thinking...",
      outputPad: 1,
      contentContainer: opts.noContainer ? undefined : { children },
      isStreaming: false,
      updateContent() { spy.updates++; },
      setHiddenThinkingLabel(label) { row.hiddenThinkingLabel = label; spy.sets++; row.updateContent(); },
      render(width) {
        const styled = STYLE + row.hiddenThinkingLabel + RESET;
        const padTo = (t) => t + " ".repeat(Math.max(0, width - tuiLib.visibleWidth(t)));
        return [" prose line", padTo(" " + styled), ...texts.slice(1).map((n) => padTo(" " + n.text))];
      },
    };
    return { row, spy, texts };
  };

  const columns = preserveColumns();
  const setCols = (n) => columns.set(n);
  const pi = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
  const fresh = async (rows) => {
    const module = await loadLabels();
    module.captureWalkerTui({ children: rows });
    return module;
  };

  try {
  {
    const { row, spy, texts: ts } = rowOf();
    const module = await fresh([row]);
    setCols(100);
    module.reconcileThinkingLabels(pi);
    check("first label is written in place (no message rebuild)", spy.updates === 0 && spy.sets === 0, "updates=" + spy.updates + " sets=" + spy.sets);
    check("label wrapper survives the in-place write", ts[0].text.startsWith(STYLE) && ts[0].text.endsWith(RESET), JSON.stringify(ts[0].text.slice(0, 12)));

    const wide = ts[0].text;
    setCols(80);
    const line = row.render(80)[1];
    const visible = plainText(line);
    check("the resize frame already carries the narrow label", visible.trimEnd().length === 78 && tuiLib.visibleWidth(line) === 80, String(visible.trimEnd().length));
    check("the narrow label was written in place, no rebuild", spy.updates === 0 && ts[0].text !== wide, "updates=" + spy.updates);
    check("narrow label matches the width math", ts[0].text.includes(logicLib.thinkingLabelForWidth(text, 80, 1)), JSON.stringify(plainText(ts[0].text).slice(-12)));
    check("rail still lands on the resized row", visible.startsWith("▏"), JSON.stringify(visible.slice(0, 6)));

    const writes = spy.writes;
    row.render(80);
    check("same width does not rewrite the label", spy.writes === writes, spy.writes + " vs " + writes);
  }

  {
    // Every thinking run in a message shares the label: patch them all.
    const { row, spy, texts: ts } = rowOf({ runs: 2 });
    const module = await fresh([row]);
    setCols(100);
    module.reconcileThinkingLabels(pi);
    check("every hidden-label run is patched", ts.every((t) => t.text.includes(row.hiddenThinkingLabel)) && spy.updates === 0, JSON.stringify(ts.map((t) => plainText(t.text).length)));
  }

  {
    // Unexpected shape: fall back to Pi's setter rather than losing the label.
    const { row, spy } = rowOf({ noContainer: true });
    const module = await fresh([row]);
    setCols(100);
    module.reconcileThinkingLabels(pi);
    check("unknown row shape falls back to setHiddenThinkingLabel", spy.sets === 1 && row.hiddenThinkingLabel.length > 0, "sets=" + spy.sets);
  }

  {
    // Streaming labels take the same in-place path.
    const { row, spy } = rowOf();
    const module = await fresh([row]);
    setCols(100);
    row.isStreaming = true;
    module.reconcileStreamingLabel(pi, undefined, 1700000000000 + 1000);
    check("streaming label is written in place", row.hiddenThinkingLabel.length > 0 && spy.updates === 0, "updates=" + spy.updates);
  }

  } finally {
    columns.restore();
  }
}


// ---------------------------------------------------------------------------
// 71. Args change detection is bounded: a megabyte of streaming content must
//     not be re-serialized on every delta.
// ---------------------------------------------------------------------------
{
  const traceLib = await loadTrace("ts");
  traceLib.resetTraceState();
  const def = { name: "write", renderCall: () => null, renderResult: () => null };
  const ctx = { isError: false, isPartial: true, executionStarted: true, argsComplete: false, state: {} };
  const entryOf = (id) => traceLib.traceUpsert("write", id, def);

  {
    const entry = entryOf("small");
    const first = { path: "/a/b.txt", offset: 1 };
    check("first small args are a change", traceLib.traceSync(entry, first, ctx) === true, "first");
    check("same args object is not a change", traceLib.traceSync(entry, first, ctx) === false, "identity");
    check("changed small args are a change", traceLib.traceSync(entry, { path: "/a/b.txt", offset: 2 }, ctx) === true, "content");
  }

  {
    // Large args: the row shows a head and a tail, so those decide a repaint.
    // Prove the bounded path deterministically: an enumerable-only payload
    // plus a non-enumerable toJSON that throws if JSON.stringify ever runs on
    // the whole megabyte. (A wall-clock threshold was CI-load dependent and
    // could not distinguish O(1) from a fast full scan.)
    const entry = entryOf("large");
    const content = "x".repeat(200000);
    let stringifyCalls = 0;
    const largeArgs = (value = content) => {
      const args = { path: "/a/big", content: value };
      Object.defineProperty(args, "toJSON", {
        enumerable: false,
        value() {
          stringifyCalls++;
          throw new Error("large args must not be JSON.stringify'd");
        },
      });
      return args;
    };
    traceLib.traceSync(entry, largeArgs(), ctx);
    let repaints = 0;
    for (let i = 0; i < 100; i++) {
      if (traceLib.traceSync(entry, largeArgs(), ctx)) repaints++;
    }
    check("large unchanged args skip stringify and stay unrepainted",
      stringifyCalls === 0 && repaints === 0, `stringify=${stringifyCalls} repaints=${repaints}`);
    check("a different tail is a change", traceLib.traceSync(entry, largeArgs(content + "y"), ctx) === true, "tail");
    check("a different head is a change", traceLib.traceSync(entry, largeArgs("y" + content.slice(1)), ctx) === true, "head");
    // Re-adopt the baseline first: the head check above changed the head.
    traceLib.traceSync(entry, largeArgs(), ctx);
    check("a middle-only change is not (it cannot show)",
      traceLib.traceSync(entry, largeArgs("x".repeat(100000) + "y" + "x".repeat(99999)), ctx) === false,
      "middle");
  }
}

// ---------------------------------------------------------------------------
// 72. Standard third-party tools: the four subagent argument shapes get rows
//     that name what they act on (target/targets/task), not a grey blob.
// ---------------------------------------------------------------------------
{
  const mod = await reuseIndex();
  const handlers = new Map();
  const piS = {
    registerTool: () => {},
    registerCommand: () => {},
    on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
    getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
  };
  (mod.default ?? mod)(piS);
  await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
  const mk = (name) => mod.collapseDefinition({
    name,
    description: name,
    parameters: {},
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  }, piS);
  const ctx = (id, args) => ({
    args, toolCallId: id, invalidate: () => {}, lastComponent: undefined, state: {},
    cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
    expanded: false, showImages: true, isError: false,
  });

  const spawnArgs = { task: "Review the collapse extension for performance", name: "review", model: "m" };
  const checkArgs = { targets: ["review", "tester"], wait: true };
  const sendArgs = { target: "review", message: "Stop and report", mode: "interrupt" };
  const cancelArgs = { target: "review" };
  const spawn = mk("spawn_agent");
  spawn.renderCall(spawnArgs, theme, ctx("s1", spawnArgs));
  mk("check_subagents").renderCall(checkArgs, theme, ctx("s2", checkArgs));
  mk("send_to_subagent").renderCall(sendArgs, theme, ctx("s3", sendArgs));
  mk("cancel_subagent").renderCall(cancelArgs, theme, ctx("s4", cancelArgs));
  // Every call above joined the spawn's run; the owner renders all four rows.
  openRun(spawn.renderCall(spawnArgs, theme, ctx("s1", spawnArgs)));
  const lines = spawn
    .renderCall(spawnArgs, theme, ctx("s1", spawnArgs))
    .render(120)
    .map(plainText);
  check("spawn row names the agent", lines[1]?.includes("spawn_agent review"), lines[1]);
  check("spawn row shows the task as a dim pair", lines[1]?.includes("spawn_agent review ") && lines[1]?.includes('task="Review the collapse extension'), lines[1]);
  check("check row lists targets", lines[2]?.includes("check_subagents review, tester"), lines[2]);
  check("send row names the target", lines[3]?.includes("send_to_subagent review"), lines[3]);
  check("send row names the target, then the message", lines[3]?.includes('send_to_subagent review message="Stop and report"'), lines[3]);
  check("cancel row names the target", lines[4]?.includes("cancel_subagent review"), lines[4]);
}

// ---------------------------------------------------------------------------
// 73. A tool with no renderers of its own opens to Pi's own stock cell: the
//     args line, the result preview, and the expanded shapes, byte-identical.
// ---------------------------------------------------------------------------
{
  const mod = await reuseIndex();
  const agent = await jiti.import("@earendil-works/pi-coding-agent");
  const themeMod = await jiti.import(path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"));
  agent.initTheme("light");
  const realTheme = themeMod.loadThemeFromPath(
    path.join(PI, "dist", "modes", "interactive", "theme", "light.json"), "truecolor");
  const ui = { requestRender() {} };
  const args = { targets: ["review"], wait: true };
  const text = "review (completed)\n\nFound three issues.\n1. count clip\n2. rail\n3. resize\n\nFull report.\nmore\nmore\nmore\nmore\nmore\nmore\nend";
  const result = { content: [{ type: "text", text }], details: {}, isError: false };
  const bare = {
    name: "check_subagents", label: "Check", description: "d", parameters: {},
    async execute() { return result; },
  };
  const mkPi = (hidden) => {
    const handlers = new Map();
    const stub = {
      registerTool: () => {}, registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: hidden }),
    };
    (mod.default ?? mod)(stub);
    return { stub, handlers };
  };
  const cell = (def, id) => {
    const c = new agent.ToolExecutionComponent(def.name, id, args, { showImages: true, imageWidthCells: 60 }, def, ui, "/repo");
    c.markExecutionStarted();
    c.setArgsComplete();
    c.updateResult(result, false);
    return c;
  };
  const same = (label, ours, stock) => {
    const a = ours.render(100);
    const b = stock.render(100);
    check(label, JSON.stringify(a) === JSON.stringify(b),
      `\nours:\n${plainText(a.join("\n"))}\nstock:\n${plainText(b.join("\n"))}`);
  };

  // Hidden thinking: the clicked row is the cell.
  {
    const { stub, handlers } = mkPi(true);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    const wrapped = mod.collapseDefinition(bare, stub);
    const ours = cell(wrapped, "w1");
    const stock = cell(bare, "s1");
    const rest = ours.render(100);
    check("bare rest is header", rest.length === 2 && rest[1].includes("▸"), JSON.stringify(rest.map(plainText)));
    check("bare header names the tool", plainText(rest[1]).includes("check_subagents"), plainText(rest[1]));
    ours.callRendererComponent.children[0].onMouse({ type: "click", button: "left" });
    ours.invalidate();
    const openView = ours.render(100);
    check("bare row keeps the other args", openView.some((l) => plainText(l).includes("check_subagents review wait=true")), JSON.stringify(openView.map(plainText)));
    ours.callRendererComponent.children[1].onMouse({ type: "click", button: "left" });
    ours.invalidate();
    // The open run keeps its top header and appends its Collapse footer.
    const openedRender = ours.render(100);
    check("bare opened cell is stock (collapsed)", JSON.stringify(openedRender.slice(2, -1)) === JSON.stringify(stock.render(100).slice(1)),
      `\nours:\n${JSON.stringify(openedRender.map(plainText))}\nstock:\n${JSON.stringify(stock.render(100).map(plainText))}`);
    stock.setExpanded(true);
    ours.setExpanded(true);
    const openedXRender = ours.render(100);
    check("bare opened cell is stock (expanded)", JSON.stringify(openedXRender.slice(2, -1)) === JSON.stringify(stock.render(100).slice(1)),
      `\nours:\n${plainText(openedXRender.slice(0, -1).join("\n"))}\nstock:\n${plainText(stock.render(100).join("\n"))}`);
  }

  // Visible thinking: collapse is inactive, so the cell must be stock too.
  {
    const { stub, handlers } = mkPi(false);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    const wrapped = mod.collapseDefinition(bare, stub);
    same("bare visible cell is stock (collapsed)", cell(wrapped, "w2"), cell(bare, "s2"));
    const ours = cell(wrapped, "w3");
    const stock = cell(bare, "s3");
    ours.setExpanded(true);
    stock.setExpanded(true);
    same("bare visible cell is stock (expanded)", ours, stock);
  }

  // Bounds: a huge result previews ten lines; a huge argument stays one line.
  {
    const big = { content: [{ type: "text", text: Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n") }], details: {}, isError: false };
    const longArgs = { body: "x".repeat(5000) };
    const { stub, handlers } = mkPi(true);
    await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
    const wrapped = mod.collapseDefinition({ ...bare, name: "big_tool" }, stub);
    const ctx = (expanded) => ({ args: longArgs, toolCallId: "b1", invalidate: () => {}, lastComponent: undefined, state: {},
      cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false, expanded, showImages: true, isError: false });
    const trace = wrapped.renderCall(longArgs, realTheme, ctx(false));
    const call = trace.render(100).join("\n");
    check("huge args line is bounded", plainText(call).length <= 102, String(plainText(call).length));
    wrapped.renderResult(big, { expanded: false, isPartial: false }, realTheme, ctx(false));
    const rest = wrapped.renderCall(longArgs, realTheme, ctx(false));
    rest.handleMouse({ type: "click", button: "left", x: 1, y: 0, width: 100, height: 1 });
    // First click opens the run; second opens the row's result preview.
    wrapped.renderCall(longArgs, realTheme, ctx(false)).children[1]?.onMouse({ type: "click", button: "left" });
    const shown = plainText(wrapped.renderCall(longArgs, realTheme, ctx(false)).render(100).join("\n"))
      .split("\n").map((line) => line.trim());
    check("huge result previews ten lines", shown.includes("line 9") && !shown.includes("line 10") && shown.some((l) => l.includes("4990 more lines")), JSON.stringify(shown.slice(-3)));
  }
}

// ---------------------------------------------------------------------------
// 74. Generic rows fill the width: the primary plain, every other argument a
//     dim key=value pair, cut at the end of the last value that fits.
// ---------------------------------------------------------------------------
{
  const mod = await reuseIndex();
  const tui = await jiti.import("@earendil-works/pi-tui");
  const agent = await jiti.import("@earendil-works/pi-coding-agent");
  const themeMod = await jiti.import(path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"));
  agent.initTheme("light");
  const realTheme = themeMod.loadThemeFromPath(
    path.join(PI, "dist", "modes", "interactive", "theme", "light.json"), "truecolor");
  const handlers = new Map();
  const piR = {
    registerTool: () => {}, registerCommand: () => {},
    on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
    getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
  };
  (mod.default ?? mod)(piR);
  await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
  const mk = (name) => mod.collapseDefinition({
    name, description: name, parameters: {},
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  }, piR);
  const ctx = (id, args) => ({
    args, toolCallId: id, invalidate: () => {}, lastComponent: undefined, state: {},
    cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
    expanded: false, showImages: true, isError: false,
  });
  const columns = preserveColumns();
  const setColumns = (value) => columns.set(value);
  const rowFor = (name, args, width, result) => {
    mod.resetTraceState?.();
    const tool = mk(name);
    const c = ctx("row-" + name, args);
    tool.renderCall(args, realTheme, c);
    if (result) tool.renderResult({ content: [{ type: "text", text: result }], details: {} }, { expanded: false, isPartial: false }, realTheme, c);
    const comp = tool.renderCall(args, realTheme, c);
    openRun(comp);
    return tool.renderCall(args, realTheme, c).render(width)[1] ?? "";
  };
  const spawnArgs = { task: "Review the collapse extension for performance regressions", name: "review", model: "anthropic/claude-sonnet-4", thinking: "high", tools: ["read", "bash", "grep"], maxDepth: 2 };
  try {
    setColumns(120);
    const wide = rowFor("spawn_agent", spawnArgs, 120);
    const wideText = plainText(wide);
    check("spawn row uses the width", wideText.length >= 100, String(wideText.length));
    check("spawn row keeps the task whole", wideText.includes('task="Review the collapse extension for performance regressions"'), wideText);
    check("spawn row cuts inside a value", wideText.endsWith("…") && /model="[^"]*…$/.test(wideText), JSON.stringify(wideText.slice(-24)));
    check("spawn row fits the width", tui.visibleWidth(wide) <= 120, String(tui.visibleWidth(wide)));

    const counted = rowFor("spawn_agent", spawnArgs, 120, "x".repeat(1300));
    check("counted row still fits", tui.visibleWidth(counted) <= 120, String(tui.visibleWidth(counted)));
    check("counted row ends with its count", plainText(counted).trimEnd().endsWith("1.3k"), JSON.stringify(plainText(counted).slice(-12)));

    setColumns(80);
    const narrow = rowFor("spawn_agent", spawnArgs, 80);
    const narrowText = plainText(narrow);
    check("narrow row keeps the head", narrowText.startsWith("▏spawn_agent review"), narrowText);
    check("narrow row still shows a pair", narrowText.includes('task="'), narrowText);
    check("narrow row fits the width", tui.visibleWidth(narrow) <= 80, String(tui.visibleWidth(narrow)));

    setColumns(120);
    const checkRow = plainText(rowFor("check_subagents", { targets: ["review"], wait: true }, 120));
    check("check row shows targets and wait", checkRow.includes("check_subagents review wait=true"), checkRow);
    const sendRow = plainText(rowFor("send_to_subagent", { target: "review", message: "Stop and report what you have so far", mode: "interrupt" }, 120));
    check("send row shows target, message, mode", sendRow.includes('send_to_subagent review message="Stop and report what you have so far" mode="interrupt"'), sendRow);
    const cancelRow = plainText(rowFor("cancel_subagent", { target: "review" }, 120));
    check("cancel row is the target alone", cancelRow.trimEnd().endsWith("▏cancel_subagent review") || cancelRow.startsWith("▏cancel_subagent review"), cancelRow);
  } finally {
    columns.restore();
  }
}

// ---------------------------------------------------------------------------
// 75. An invisible message must not split a run: nothing renders between the
//     rows, so the split would leave a blank line with no content
//     (subagent-results notifications are custom messages with display:false).
// ---------------------------------------------------------------------------
{
  const traceLib = await loadTrace("ts");
  traceLib.resetTraceState();
  const def = { name: "bash", renderCall: () => null, renderResult: () => null };
  const ctx = { isError: false, isPartial: false, executionStarted: true, argsComplete: true, state: {} };
  const owner = (id) => {
    const entry = traceLib.traceUpsert("bash", id, def);
    traceLib.traceSync(entry, { command: "ls" }, ctx);
    return entry;
  };
  const a = owner("a");
  traceLib.traceOnMessageStart({ message: { role: "custom", customType: "subagent-results", display: false } });
  const b = owner("b");
  check("hidden custom message keeps the run", b.runId === a.runId && traceLib.traceOwnerId(a.runId) === "a", `${a.runId}/${b.runId}`);
  traceLib.traceOnMessageStart({ message: { role: "system", content: "sys" } });
  const c = owner("c");
  check("system message keeps the run", c.runId === a.runId, `${a.runId}/${c.runId}`);
  traceLib.traceOnMessageStart({ message: { role: "custom", customType: "note", display: true } });
  const d = owner("d");
  check("visible custom message splits", d.runId !== a.runId, `${a.runId}/${d.runId}`);
  traceLib.traceOnMessageStart({ message: { role: "user", content: "hi" } });
  const e = owner("e");
  check("user message splits", e.runId !== d.runId, `${d.runId}/${e.runId}`);
  traceLib.traceOnMessageStart({ message: { role: "custom", customType: "x" } });
  const f = owner("f");
  check("custom message without display splits", f.runId !== e.runId, `${e.runId}/${f.runId}`);
}

// ---------------------------------------------------------------------------
// 75. A live call has no result to count, and a builtin's summary stops
//     changing early (write: after the path; edit: after the path). While the
//     call is live the row therefore streams the arguments the summary hides,
//     and the right column reports the text written so far. Both settle away
//     the moment the result lands.
// ---------------------------------------------------------------------------
{
  const mod = await reuseIndex();
  const logic = await jiti.import(path.join(HERE, "logic.ts"));
  const agent = await jiti.import("@earendil-works/pi-coding-agent");
  const themeMod = await jiti.import(path.join(PI, "dist", "modes", "interactive", "theme", "theme.js"));
  agent.initTheme("light");
  themeMod.loadThemeFromPath(path.join(PI, "dist", "modes", "interactive", "theme", "light.json"), "truecolor");
  const handlers = new Map();
  const piS = {
    registerTool: () => {}, registerCommand: () => {},
    on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
    getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
  };
  (mod.default ?? mod)(piS);
  await handlers.get("session_start")[0]({}, { hasUI: false, sessionManager: { getEntries: () => [] } });
  const mk = (name) => mod.collapseDefinition({
    name, description: name, parameters: {},
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  }, piS);
  const opts = { showImages: true, imageWidthCells: 60 };
  const ui = { requestRender() {} };
  const chars = (args) => logic.formatCharCount(logic.argsTextChars(args));

  // One run, one owner: rows render in transcript order (block 72's rule).
  const body = "export function f() {\n  return 1;\n}\n" + "x".repeat(1200);
  const wArgs = { path: "/repo/src/mod.ts", content: body };
  const eArgs = { path: "/repo/src/mod.ts", oldText: "const a = 1;", newText: "const a = 2;" };
  const bArgs = { command: "npm run build", timeout: 30, description: "Build the extension" };
  const gArgs = { pattern: "rail", path: "src", glob: "*.ts", ignoreCase: true };
  const rArgs = { path: "/repo/a.ts", offset: 1, limit: 20 };
  const xArgs = { path: "/repo/broken.ts", content: "hello" };
  const sArgs = { path: "/repo/short.ts", content: "hi" };
  const cases = [["write", wArgs], ["edit", eArgs], ["bash", bArgs], ["grep", gArgs], ["read", rArgs], ["write", {}], ["write", xArgs], ["write", sArgs]];
  const comps = cases.map(([name, args], i) => new agent.ToolExecutionComponent(name, `live-${i}`, args, opts, mk(name), ui, "/repo"));
  const owner = comps[0];
  // Live runs rest closed; open the run so the streaming rows are visible.
  owner.render(120);
  owner.callRendererComponent.children[0]?.onMouse?.({ type: "click", button: "left" });
  const rows = () => owner.render(120).map(plainText)
    .filter((l) => !/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\d+ \w/.test(l))
    .filter(isRow).filter((l) => !l.includes("Collapse"));

  check("every live tool has a row", rows().length === cases.length, `${rows().length}`);
  check("live write row streams the body", rows()[0].includes('content="export function f()'), rows()[0]);
  check("live write row counts the args text", rows()[0].trimEnd().endsWith(chars(wArgs)), rows()[0]);
  check("live edit row streams oldText", rows()[1].includes('oldText="const a = 1;"'), rows()[1]);
  check("live edit row streams newText", rows()[1].includes('newText="const a = 2;"'), rows()[1]);
  check("live bash row streams the description", rows()[2].includes('description="Build the extension"'), rows()[2]);
  check("live bash row keeps its command grammar", rows()[2].includes("$ npm run build (timeout 30s)"), rows()[2]);
  check("live bash row hides little, so no count", !/\d\.\dk\b/.test(rows()[2]), rows()[2]);
  check("live grep row streams its flags", rows()[3].includes('glob="*.ts" ignoreCase=true'), rows()[3]);
  check("live grep row fits its flags, so no count", !/\d\.\dk\b/.test(rows()[3]), rows()[3]);
  check("live read row has no hidden args", !rows()[4].includes("offset="), rows()[4]);
  // The count is a fallback for hidden text, not a badge: it appears only when
  // the hidden args do not fit.
  check("live read row shows the wheel, no count", /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]read \/repo\/a\.ts:1-20$/.test(plainText(rows()[4]).trimEnd()), rows()[4]);
  check("live short write row shows the wheel, no count", rows()[7].includes('content="hi"') && /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(plainText(rows()[7]).trimEnd()), rows()[7]);
  check("bare call row shows the wheel, no count", /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]write$/.test(plainText(rows()[5]).trimEnd()) && !/\d\.\dk\b/.test(rows()[5]), JSON.stringify(rows()[5]));
  check("live rows fit the terminal", rows().every((row) => row.length <= 118), rows().map((r) => r.length).join(","));

  // Settled: the count is the result's, and the hidden args are gone.
  const wResult = { content: [{ type: "text", text: "Wrote 1240 bytes" }], isError: false };
  comps[0].updateResult(wResult, false);
  const settled = rows()[0];
  check("settled write row drops the body", !settled.includes("content="), settled);
  check("settled write row counts the result", settled.trimEnd().endsWith(logic.formatCharCount(16)), settled);
  check("settled write row is one padded line", settled.startsWith("▏write /repo/src/mod.ts") && settled.length === 118, JSON.stringify(settled));
  check("settling one row leaves the others live", rows()[1].includes('oldText="const a = 1;"'), rows()[1]);

  comps[1].updateResult({ content: [{ type: "text", text: "Edited" }], isError: false }, false);
  check("settled edit row drops the texts", !rows()[1].includes("oldText="), rows()[1]);
  comps[2].updateResult({ content: [{ type: "text", text: "built" }], isError: false }, false);
  check("settled bash row drops the description", !rows()[2].includes("description="), rows()[2]);

  // Failure settles the row too: no body, and the head takes the error style.
  comps[6].updateResult({ content: [{ type: "text", text: "disk full" }], isError: true }, false);
  check("failed write row drops the body", !rows()[6].includes("content="), rows()[6]);
  check("failed write row still names the file", rows()[6].includes("write /repo/broken.ts"), rows()[6]);

  // A megabyte argument must not cost the frame: values are sliced, the count
  // is a string length, and only the head is quoted.
  const big = [["write", { path: "/repo/big.ts", content: "x".repeat(5_000_000) }]];
  const bigComp = new agent.ToolExecutionComponent("write", "live-big", big[0][1], opts, mk("write"), ui, "/repo");
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) bigComp.render(120);
  const per = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
  check("5MB live write row stays cheap", per < 0.5, `${per.toFixed(3)}ms`);

}

// ---------------------------------------------------------------------------
// 76. Live wheel: live rows swap the dim rail for a braille wheel (Pi
// Loader's own frames, same 80ms cadence, wall-clock phase). Same speed,
// arbitrary phase — phase lockstep was tried and abandoned (see the note
// on breatheFrame).
// ---------------------------------------------------------------------------
{
  const rowsLib = await loadRows("ts");
  const tuiLib = await jiti.import("@earendil-works/pi-tui");
  const { CollapsedLine } = rowsLib;
  check("wheel frames exported", Array.isArray(rowsLib.WHEEL_FRAMES) && rowsLib.WHEEL_FRAMES.length === 10, JSON.stringify(rowsLib.WHEEL_FRAMES));
  check("wheel frames match Pi Loader order", JSON.stringify(rowsLib.WHEEL_FRAMES) === JSON.stringify(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]), JSON.stringify(rowsLib.WHEEL_FRAMES));
  // Absolute wall-clock grid, no anchor: explicit timestamps suffice.
  const T0 = 1700000000000;
  check("wheel advances on the wall clock", rowsLib.breatheWheel(T0) === "⠋" && rowsLib.breatheWheel(T0 + 80) === "⠙" && rowsLib.breatheWheel(T0 + 160) === "⠹", `${rowsLib.breatheWheel(T0)} ${rowsLib.breatheWheel(T0 + 80)} ${rowsLib.breatheWheel(T0 + 160)}`);
  check("wheel wraps after a full rotation", rowsLib.breatheWheel(T0 + 800) === "⠋", rowsLib.breatheWheel(T0 + 800));
  check("negative time parks at frame zero", rowsLib.breatheFrame(-1) === 0, String(rowsLib.breatheFrame(-1)));
  const columns = preserveColumns();
  columns.set(60);
  try {
  const LEFT = ansiTheme.fg("accent", "$ ls");
  const settled = new CollapsedLine(LEFT, ansiTheme.fg("dim", "1.0k"), 1, ansiTheme, false).render(60)[0];
  check("settled rail stays dim", settled.startsWith(ansiTheme.fg("dim", "▏")), JSON.stringify(settled.slice(0, 24)));
  // Live rows replace the rail with a wheel glyph — whichever frame the wall
  // clock currently shows (frame membership, not an exact frame: no anchor).
  function live0_ansi() { return new CollapsedLine(LEFT, ansiTheme.fg("dim", "1.9k"), 1, ansiTheme, true).render(60)[0]; }
  const live0 = live0_ansi();
  check("live rail replaced by wheel", rowsLib.WHEEL_FRAMES.includes(plainText(live0)[0]), JSON.stringify(plainText(live0).slice(0, 8)));
  check("live rail keeps column 2", tuiLib.visibleWidth(live0_ansi().slice(0, live0_ansi().indexOf("$"))) === 1 && plainText(live0_ansi()).indexOf("$") === 1, JSON.stringify(plainText(live0_ansi()).slice(0, 8)));
  const live1 = new CollapsedLine(LEFT, ansiTheme.fg("dim", "1.9k"), 1, ansiTheme, true).render(60)[0];
  check("wheel keeps width", tuiLib.visibleWidth(live0) === tuiLib.visibleWidth(live1), `${tuiLib.visibleWidth(live0)} vs ${tuiLib.visibleWidth(live1)}`);
  check("live count matches settled (dim)", rowsLib.liveCountSuffix(theme, 1900).includes("<dim>"), JSON.stringify(rowsLib.liveCountSuffix(theme, 1900)));
  } finally {
    columns.restore();
  }
}

// ---------------------------------------------------------------------------
// 77. (retired) Turn-anchored sync lived here through r72; the handlers are
// gone with the epoch. The number stays reserved so history keeps its shape.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 79. Status line: /collapse reports the wheel state (frame, glyph, live
// rows, timer ticks) for eyeballing the animation.
// ---------------------------------------------------------------------------
{
  const syncMod3 = await reuseIndex();
  const pi3 = createMockPi();
  (syncMod3.default ?? syncMod3)(pi3);
  const readStatus = async () => {
    const notes = [];
    await pi3.commands.get("collapse").handler("", { ui: { notify: (m) => notes.push(m) } });
    return notes.join("");
  };
  check("status reports the wheel state", /breathe: frame=\d+ wheel=[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] live=\d+ ticks=\d+/.test(await readStatus()), (await readStatus()).match(/breathe:[^;]*/)?.[0]);
}

// ---------------------------------------------------------------------------
// 80-82. (retired) Tick-comb phase tracking, quiet reset, and poke-blindness
// lived here through r72; the tracker is gone with the epoch. Numbers stay
// reserved so history keeps its shape.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 78. Repaint driver: the 80ms timer pokes live rows so the wheel keeps
// turning, whether or not Pi's own cycle repaints them.
// ---------------------------------------------------------------------------
{
  const syncMod2 = await reuseIndex();
  const pi2 = createMockPi();
  (syncMod2.default ?? syncMod2)(pi2);
  const bash2 = pi2.tools.get("bash");
  const mkLive = (id) => {
    let invalidated = 0;
    const liveCtx = {
      args: { command: "sleep 5" }, toolCallId: id,
      invalidate: () => { invalidated++; },
      lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: true,
      expanded: false, showImages: true, isError: false,
    };
    return { liveCtx, invalidated: () => invalidated };
  };
  // A live row renders a wheel glyph, and the timer pokes it every tick so
  // the wheel advances for as long as the row stays live.
  const live = mkLive("w-live");
  const setupLine = bash2.renderCall(live.liveCtx.args, theme, live.liveCtx).render(120).join("");
  check("live row shows a wheel glyph", /^<accent>[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]<\/>/.test(setupLine), setupLine.slice(0, 120));
  syncMod2.breatheTick(pi2);
  check("timer pokes live rows", live.invalidated() === 1, String(live.invalidated()));
  syncMod2.breatheTick(pi2);
  check("timer keeps poking while rows live", live.invalidated() === 2, String(live.invalidated()));
}

// ---------------------------------------------------------------------------
// 83. Expanded-row durations: the original renderers stamp startedAt/endedAt
// on context.state (here: the trace entry) on first execution and completion
// renders. An entry first observed late must not stamp both at expand time
// ("Took 0.0s") — and must never show a negative duration.
// ---------------------------------------------------------------------------
{
  const traceLib = await loadTrace("js");
  // Unit: stamps land on first observed execution and on result.
  const started = traceLib.traceUpsert("bash", "dur-start", { name: "bash" });
  traceLib.traceSync(started, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
  check("execution start stamps startedAt", started.startedAt > 0, String(started.startedAt));
  traceLib.traceSync(started, { command: "sleep 5" }, { executionStarted: true, isPartial: false }, undefined, { content: [{ type: "text", text: "slept 5" }] });
  check("result stamps endedAt", started.endedAt >= started.startedAt, `${started.endedAt} >= ${started.startedAt}`);
  // A streaming partial must not stamp the end (it lands milliseconds after
  // the start — that early stamp is exactly the "Took 0.0s" bug).
  const streaming = traceLib.traceUpsert("bash", "dur-partial", { name: "bash" });
  traceLib.traceSync(streaming, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
  traceLib.traceSync(streaming, { command: "sleep 5" }, { executionStarted: true, isPartial: true }, undefined, { content: [{ type: "text", text: "partial" }] });
  check("partial result does not stamp endedAt", streaming.startedAt > 0 && streaming.endedAt === undefined, `${streaming.startedAt} ${streaming.endedAt}`);
  // Unit: a call first observed already finished keeps startedAt unset (its
  // true start is unknowable — no duration line beats a wrong one).
  const late = traceLib.traceUpsert("bash", "dur-late", { name: "bash" });
  traceLib.traceSync(late, { command: "sleep 5" }, { executionStarted: true, isPartial: false }, undefined, { content: [{ type: "text", text: "slept 5" }] });
  check("late-observed completion leaves startedAt unset", late.startedAt === undefined && late.endedAt > 0, `${late.startedAt} ${late.endedAt}`);
  // Integration: a live-observed 14s execution shows its true duration when
  // expanded (wall-clock stubbed so the span is exact).
  const syncMod = await reuseIndex();
  syncMod.resetTraceState();
  const piD = createMockPi();
  (syncMod.default ?? syncMod)(piD);
  const bashD = piD.tools.get("bash");
  const liveEntries = syncMod.traceEntries;
  const realNow = Date.now;
  let mockNow = 1700000000000;
  Date.now = () => mockNow;
  try {
    const mkCtx = (id, flags) => ({
      args: { command: "sleep 14" }, toolCallId: id,
      invalidate: () => {},
      lastComponent: undefined, state: {}, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: true,
      expanded: false, showImages: true, isError: false,
      ...flags,
    });
    bashD.renderCall({ command: "sleep 14" }, theme, mkCtx("dur-live", {}));
    mockNow += 14000;
    const res = { content: [{ type: "text", text: "slept 14" }] };
    bashD.renderResult(res, { expanded: false, isPartial: false }, theme, mkCtx("dur-live", { isPartial: false }));
    liveEntries.get("dur-live").rowOpen = true;
    const durComp = bashD.renderCall({ command: "sleep 14" }, theme, mkCtx("dur-live", { isPartial: false }));
    openRun(durComp);
    const expanded = bashD.renderCall({ command: "sleep 14" }, theme, mkCtx("dur-live", { isPartial: false })).render(120).join("");
    check("expanded row shows the true duration", expanded.includes("Took 14.0s"), expanded.slice(-160));
    // Integration: a late-observed completion shows no duration line rather
    // than a stamped-at-expand (zero or negative) one. Fresh registry so
    // this entry owns its run (otherwise the wrapper renders empty).
    syncMod.resetTraceState();
    bashD.renderResult(res, { expanded: false, isPartial: false }, theme, mkCtx("dur-done", { isPartial: false }));
    liveEntries.get("dur-done").rowOpen = true;
    openRun(bashD.renderCall({ command: "sleep 14" }, theme, mkCtx("dur-done", { isPartial: false })));
    const lateOut = bashD.renderCall({ command: "sleep 14" }, theme, mkCtx("dur-done", { isPartial: false })).render(120).join("");
    check("late-observed row shows no duration", !lateOut.includes("Took"), lateOut.slice(-160));
  } finally {
    Date.now = realNow;
  }
}

// ---------------------------------------------------------------------------
// 83a-2. Nested argument + same-length result changes are still changes.
// argsSignature used to size only TOP-LEVEL strings, so an `edit` (strings
// nested in edits[]) serialized 200KB on every delta; once a top-level string
// exceeded the budget, a nested change was never noticed either.
// traceSync used to compare results only by hasResult, so a partial result
// that changed text without changing length never repainted.
// ---------------------------------------------------------------------------
{
  const traceLib = await loadTrace("js");
  const large = "a".repeat(5000);
  const e = traceLib.traceUpsert("edit", "sig-nested", { name: "edit" });
  check("first nested args sync is a change",
    traceLib.traceSync(e, { content: large, edits: [{ oldText: "x", newText: "y" }] }, { argsComplete: true }) === true);
  check("nested argument change is detected",
    traceLib.traceSync(e, { content: large, edits: [{ oldText: "x", newText: "z" }] }, { argsComplete: true }) === true);
  const r = traceLib.traceUpsert("bash", "sig-result", { name: "bash" });
  check("first result is a change",
    traceLib.traceSync(r, { command: "x" }, { isPartial: true }, 1, { content: [{ type: "text", text: "abc" }] }) === true);
  check("same-length result text change is detected",
    traceLib.traceSync(r, { command: "x" }, { isPartial: true }, 1, { content: [{ type: "text", text: "abd" }] }) === true);
  check("identical result content is not a change",
    traceLib.traceSync(r, { command: "x" }, { isPartial: true }, 1, { content: [{ type: "text", text: "abd" }] }) === false);
  // Per-part boundaries, details and non-text parts all affect the row.
  const parts = traceLib.traceUpsert("bash", "sig-parts", { name: "bash" });
  traceLib.traceSync(parts, { command: "x" }, { isPartial: true }, 1, {
    content: [{ type: "text", text: "aa" }, { type: "text", text: "bb" }],
  });
  check("same-total middle result part change is detected",
    traceLib.traceSync(parts, { command: "x" }, { isPartial: true }, 1, {
      content: [{ type: "text", text: "aa" }, { type: "text", text: "cc" }],
    }) === true);
  const details = traceLib.traceUpsert("bash", "sig-details", { name: "bash" });
  traceLib.traceSync(details, { command: "x" }, { isPartial: true }, 1, {
    content: [{ type: "text", text: "same" }], details: { diff: "a" },
  });
  check("result details change is detected",
    traceLib.traceSync(details, { command: "x" }, { isPartial: true }, 1, {
      content: [{ type: "text", text: "same" }], details: { diff: "b" },
    }) === true);
  const image = traceLib.traceUpsert("bash", "sig-image", { name: "bash" });
  traceLib.traceSync(image, { command: "x" }, { isPartial: true }, 1, {
    content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
  });
  check("same-length image result change is detected",
    traceLib.traceSync(image, { command: "x" }, { isPartial: true }, 1, {
      content: [{ type: "image", mimeType: "image/png", data: "BBBB" }],
    }) === true);
}

// ---------------------------------------------------------------------------
// 83b. Every row in a multi-tool run shows its OWN duration. The opened-row
// renderer receives the run owner's context (which carries the FIRST tool's
// durationMs); copying that context wholesale made every row say the first
// tool's time, often `Took 0.0s` for a fast bash call.
// ---------------------------------------------------------------------------
{
  const syncMod = await reuseIndex();
  syncMod.resetTraceState();
  const pi7 = createMockPi();
  (syncMod.default ?? syncMod)(pi7);
  const bash7 = pi7.tools.get("bash");
  const mkCtx = (id, durationMs, flags = {}) => ({
    args: { command: id }, toolCallId: id,
    invalidate: () => {},
    lastComponent: undefined, state: {}, cwd: "/repo",
    executionStarted: true, argsComplete: true, isPartial: true,
    expanded: false, showImages: true, isError: false,
    durationMs,
    ...flags,
  });
  const call = (id, durationMs, flags = {}) =>
    bash7.renderCall({ command: id }, theme, mkCtx(id, durationMs, flags));
  const result = (id, durationMs) =>
    bash7.renderResult({ content: [{ type: "text", text: "done" }] },
      { expanded: false, isPartial: false }, theme,
      mkCtx(id, durationMs, { isPartial: false }));
  call("multi-a", 0);
  result("multi-a", 0);
  call("multi-b", 5000);
  result("multi-b", 5000);
  const opened = openRun(call("multi-a", 0, { isPartial: false }));
  opened.children?.[2]?.onMouse?.({ type: "click", button: "left" });
  const text = opened.render?.(120).join("") ?? "";
  check("each expanded row shows its own duration",
    text.includes("Took 5.0s") && !text.includes("Took 0.0s"), text.slice(-240));
}

// ---------------------------------------------------------------------------
// 84. Cross-mode timing: a run observed in hidden mode never invoked the
// original renderers, so Pi's own state lacks the stamps a visible render
// expects (it would stamp both at switch time). The entry bridges both
// directions — and never overwrites exact stamps with approximate ones.
// ---------------------------------------------------------------------------
{
  const syncMod = await reuseIndex();
  syncMod.resetTraceState();
  const pi6 = createMockPi();
  (syncMod.default ?? syncMod)(pi6);
  const bash6 = pi6.tools.get("bash");
  const mkCtx = (id, flags) => ({
    args: { command: "sleep 5" }, toolCallId: id,
    invalidate: () => {},
    lastComponent: undefined, state: {}, cwd: "/repo",
    executionStarted: true, argsComplete: true, isPartial: true,
    expanded: false, showImages: true, isError: false,
    ...flags,
  });
  const doneRes = { content: [{ type: "text", text: "slept 5" }] };
  // A hidden-observed run seeds the entry; a later render with fresh Pi
  // state (as after a mode switch) picks the seeds up.
  bash6.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-fill", {}));
  bash6.renderResult(doneRes, { expanded: false, isPartial: false }, theme, mkCtx("dur-fill", { isPartial: false }));
  const freshState = {};
  bash6.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-fill", { isPartial: false, state: freshState }));
  check("backfill fills Pi state gaps", typeof freshState.startedAt === "number" && freshState.endedAt >= freshState.startedAt, JSON.stringify({ startedAt: freshState.startedAt, endedAt: freshState.endedAt }));
  // ...but never overwrites exact stamps Pi already holds.
  const T0 = 1699999990000;
  const exactState = { startedAt: T0, endedAt: T0 + 14000 };
  bash6.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-noover", { state: exactState }));
  check("backfill never overwrites exact stamps", exactState.startedAt === T0 && exactState.endedAt === T0 + 14000, JSON.stringify({ startedAt: exactState.startedAt, endedAt: exactState.endedAt }));
  // Reverse direction: Pi's exact stamps (e.g. from a visible run) seed an
  // entry that has none, so a later hidden expand shows the true duration.
  bash6.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-adopt", { state: { startedAt: T0, endedAt: T0 + 14000 } }));
  const adopted = syncMod.traceEntries.get("dur-adopt");
  check("entry adopts Pi state stamps", adopted.startedAt === T0 && adopted.endedAt === T0 + 14000, `${adopted.startedAt} ${adopted.endedAt}`);
}

// ---------------------------------------------------------------------------
// 85. Streaming thinking row: Pi's hidden-thinking row keeps collapse's
// rail once settled, but while the row is still being appended to
// (isStreaming) the pad cell shows the wall-clock wheel instead.
// ---------------------------------------------------------------------------
{
  const labelsLib = await loadLabels();
  const logicLib = await jiti.import(path.join(HERE, "logic.js"));
  const frames = logicLib.WHEEL_FRAMES;
  const rail = logicLib.ROW_RAIL;
  const piL = createMockPi();
  const mkRow = (streaming) => {
    const label = "\u2026 thinking preview";
    return {
      hiddenThinkingLabel: label,
      outputPad: 2,
      isStreaming: streaming,
      lastMessage: { role: "assistant", content: [] },
      render: () => [`  ${label}`],
    };
  };
  const hasWheel = (s) => frames.some((f) => s.includes(f));
  const sRow = mkRow(true);
  labelsLib.installRowRail(sRow, piL);
  const sOut = sRow.render(100).join("");
  check("streaming thinking row shows the wheel", hasWheel(sOut) && !sOut.includes(rail), JSON.stringify(sOut));
  const dRow = mkRow(false);
  labelsLib.installRowRail(dRow, piL);
  const dOut = dRow.render(100).join("");
  check("settled thinking row keeps the rail", dOut.includes(rail) && !hasWheel(dOut), JSON.stringify(dOut));
}

// ---------------------------------------------------------------------------
// 86. Pre-reload timings survive: session_start recovers execution windows
// from persisted message timestamps, so expanding a history row shows its
// true duration instead of no Took line at all.
// ---------------------------------------------------------------------------
{
  const T0 = 1700000000000;
  const traceLib = await loadTrace("js");
  traceLib.noteHistoryTimings(new Map([["dur-hist-s", { startedAt: T0, endedAt: T0 + 5000 }]]));
  const seeded = traceLib.traceUpsert("bash", "dur-hist-s", { name: "bash" });
  traceLib.traceSync(seeded, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
  check("history start beats the fallback stamp", seeded.startedAt === T0, String(seeded.startedAt));
  traceLib.traceSync(seeded, { command: "sleep 5" }, { executionStarted: true, isPartial: false }, undefined, { content: [{ type: "text", text: "slept 5" }] });
  check("history end beats the fallback stamp", seeded.endedAt === T0 + 5000, String(seeded.endedAt));
  // ...but Pi's live stamps still win over history.
  traceLib.noteHistoryTimings(new Map([["dur-hist-p", { startedAt: T0, endedAt: T0 + 5000 }]]));
  const live = traceLib.traceUpsert("bash", "dur-hist-p", { name: "bash" });
  traceLib.traceSync(live, { command: "sleep 5" }, { executionStarted: true, isPartial: true, state: { startedAt: T0 + 7000 } });
  check("live Pi stamps beat history", live.startedAt === T0 + 7000, String(live.startedAt));
  // Full path: session_start with timestamped history, then expand.
  const syncMod = await reuseIndex();
  syncMod.resetTraceState();
  const piH = createMockPi();
  (syncMod.default ?? syncMod)(piH);
  const bashH = piH.tools.get("bash");
  const iso = (ms) => new Date(ms).toISOString();
  await piH.handlers.get("session_start")[0]({}, {
    hasUI: true, ui: { setHiddenThinkingLabel() {} },
    sessionManager: { getEntries: () => [
      { type: "message", timestamp: iso(T0 - 9000), message: { role: "assistant", timestamp: T0, content: [{ type: "toolCall", id: "dur-hist", name: "bash", args: { command: "sleep 5" } }] } },
      { type: "message", timestamp: iso(T0 + 5000), message: { role: "toolResult", timestamp: T0 + 5000, toolCallId: "dur-hist", toolName: "bash", content: [{ type: "text", text: "slept 5" }] } },
    ] },
  });
  const mkCtx = (id, flags) => ({
    args: { command: "sleep 5" }, toolCallId: id,
    invalidate: () => {},
    lastComponent: undefined, state: {}, cwd: "/repo",
    executionStarted: true, argsComplete: true, isPartial: false,
    expanded: false, showImages: true, isError: false,
    ...flags,
  });
  const res = { content: [{ type: "text", text: "slept 5" }] };
  bashH.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-hist", {}));
  bashH.renderResult(res, { expanded: false, isPartial: false }, theme, mkCtx("dur-hist", {}));
  syncMod.traceEntries.get("dur-hist").rowOpen = true;
  openRun(bashH.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-hist", {})));
  const histOut = bashH.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-hist", {})).render(120).join("");
  check("history row expands with its true duration", histOut.includes("Took 14.0s"), histOut.slice(-160));
  // Prod order: rebuild renders run BEFORE session_start fills the map, so
  // fallback stamps land first — the true windows must still upgrade them
  // when they arrive (otherwise every row reads its age at reload).
  syncMod.resetTraceState();
  bashH.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-poison", { executionStarted: false }));
  bashH.renderResult(res, { expanded: false, isPartial: false }, theme, mkCtx("dur-poison", { executionStarted: false }));
  await piH.handlers.get("session_start")[0]({}, {
    hasUI: true, ui: { setHiddenThinkingLabel() {} },
    sessionManager: { getEntries: () => [
      { type: "message", timestamp: iso(T0 - 9000), message: { role: "assistant", timestamp: T0, content: [{ type: "toolCall", id: "dur-poison", name: "bash", args: { command: "sleep 5" } }] } },
      { type: "message", timestamp: iso(T0 + 5000), message: { role: "toolResult", timestamp: T0 + 5000, toolCallId: "dur-poison", toolName: "bash", content: [{ type: "text", text: "slept 5" }] } },
    ] },
  });
  syncMod.traceEntries.get("dur-poison").rowOpen = true;
  openRun(bashH.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-poison", {})));
  const poisonOut = bashH.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-poison", {})).render(120).join("");
  check("late history upgrades fallback stamps", poisonOut.includes("Took 14.0s"), poisonOut.slice(-160));
  // Units: a fallback start upgrades when history arrives; an exact Pi
  // stamp never downgrades.
  const up = traceLib.traceUpsert("bash", "dur-up", { name: "bash" });
  traceLib.traceSync(up, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
  const fbStart = up.startedAt;
  traceLib.noteHistoryTimings(new Map([["dur-up", { startedAt: T0, endedAt: T0 + 5000 }]]));
  traceLib.traceSync(up, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
  check("fallback start upgrades to history", up.startedAt === T0 && fbStart !== T0, `${fbStart} -> ${up.startedAt}`);
  const keep = traceLib.traceUpsert("bash", "dur-keep", { name: "bash" });
  traceLib.traceSync(keep, { command: "sleep 5" }, { executionStarted: true, isPartial: true, state: { startedAt: T0 + 7000 } });
  traceLib.noteHistoryTimings(new Map([["dur-keep", { startedAt: T0, endedAt: T0 + 5000 }]]));
  traceLib.traceSync(keep, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
  check("exact Pi stamp never downgrades to history", keep.startedAt === T0 + 7000, String(keep.startedAt));
}

// ---------------------------------------------------------------------------
// 87. Timing diagnostics: /collapse reports history windows recovered vs
// stamps adopted per source, so a wrong duration points at its link.
// ---------------------------------------------------------------------------
{
  const traceLib = await loadTrace("js");
  traceLib.resetTraceState();
  check("empty timing status", traceLib.timingStatus().includes("history=0 windows"), traceLib.timingStatus());
  const T0 = 1700000000000;
  traceLib.noteHistoryTimings(new Map([["dur-diag", { startedAt: T0, endedAt: T0 + 5000 }]]));
  const diag = traceLib.traceUpsert("bash", "dur-diag", { name: "bash" });
  traceLib.traceSync(diag, { command: "sleep 5" }, { executionStarted: true, isPartial: false });
  traceLib.traceSync(diag, { command: "sleep 5" }, { executionStarted: true, isPartial: false }, undefined, { content: [] });
  const status = traceLib.timingStatus();
  check("status counts history windows", status.includes("history=1 windows"), status);
  check("status counts history starts", /start\([^)]*history=1/.test(status), status);
  check("status counts history ends", /end\([^)]*history=1/.test(status), status);
}

// ---------------------------------------------------------------------------
// 88. Replay artifacts: Pi's renderResult stamps endedAt with no
// executionStarted gate, so a history replay rendered in visible mode
// (e.g. the reload window before hidden applies) freezes ends at switch
// time. Pi ends are trusted only from a component that actually executed;
// otherwise history corrects them.
// ---------------------------------------------------------------------------
{
  const T0 = 1700000000000;
  const R_SWITCH = T0 + 777777;
  const traceLib = await loadTrace("js");
  const rep = traceLib.traceUpsert("bash", "dur-replay", { name: "bash" });
  // Visible replay stamps Pi state at switch time; hidden adoption poisons.
  traceLib.traceSync(rep, { command: "sleep 5" }, { executionStarted: true, isPartial: false, state: { endedAt: R_SWITCH } });
  check("replay stamp adopts (old behavior)", rep.endedAt === R_SWITCH, String(rep.endedAt));
  traceLib.noteHistoryTimings(new Map([["dur-replay", { startedAt: T0, endedAt: T0 + 5000 }]]));
  // History replays never execute: the artifact must heal to history.
  traceLib.traceSync(rep, { command: "sleep 5" }, { executionStarted: false, isPartial: false });
  check("replay artifact heals to history", rep.endedAt === T0 + 5000, String(rep.endedAt));
  // ...while a live component's exact Pi stamps still win.
  const live = traceLib.traceUpsert("bash", "dur-replay-live", { name: "bash" });
  traceLib.noteHistoryTimings(new Map([["dur-replay-live", { startedAt: T0, endedAt: T0 + 5000 }]]));
  traceLib.traceSync(live, { command: "sleep 5" }, { executionStarted: true, isPartial: false, state: { endedAt: T0 + 9000 } });
  check("live Pi end beats history", live.endedAt === T0 + 9000, String(live.endedAt));
  // Without a history window the replay artifact must still clear instead of
  // staying marked as an exact Pi stamp.
  const noHist = traceLib.traceUpsert("bash", "dur-replay-nohist", { name: "bash" });
  traceLib.traceSync(noHist, { command: "sleep 5" }, {
    executionStarted: true, isPartial: false, state: { endedAt: R_SWITCH },
  });
  traceLib.traceSync(noHist, { command: "sleep 5" }, { executionStarted: false, isPartial: false });
  check("poisoned Pi end clears without history",
    noHist.endedAt !== R_SWITCH && noHist.endedAtSrc !== "pi",
    JSON.stringify({ endedAt: noHist.endedAt, src: noHist.endedAtSrc }));
  const histDrop = traceLib.traceUpsert("bash", "dur-replay-drop", { name: "bash" });
  traceLib.traceSync(histDrop, { command: "sleep 5" }, { executionStarted: false, isPartial: false });
  histDrop.endedAt = R_SWITCH;
  histDrop.endedAtSrc = "pi";
  traceLib.noteHistoryTimings(new Map());
  check("noteHistoryTimings drops a poisoned Pi end without a window",
    histDrop.endedAt === undefined && histDrop.endedAtSrc === undefined,
    JSON.stringify({ endedAt: histDrop.endedAt, src: histDrop.endedAtSrc }));
  const histFix = traceLib.traceUpsert("bash", "dur-replay-fix", { name: "bash" });
  traceLib.traceSync(histFix, { command: "sleep 5" }, { executionStarted: false, isPartial: false });
  histFix.endedAt = R_SWITCH;
  histFix.endedAtSrc = "pi";
  traceLib.noteHistoryTimings(new Map([["dur-replay-fix", { startedAt: T0, endedAt: T0 + 5000 }]]));
  check("noteHistoryTimings heals a poisoned Pi end",
    histFix.endedAt === T0 + 5000 && histFix.endedAtSrc === "history",
    JSON.stringify({ endedAt: histFix.endedAt, src: histFix.endedAtSrc }));
}

// ---------------------------------------------------------------------------
// 89. Backfill upgrades stale Pi stamps: a reload-time artifact in Pi's own
// state (visible replay window) must yield to exact/persisted entry stamps,
// or hidden and visible disagree about the same execution. Fallback entry
// values never clobber Pi state.
// ---------------------------------------------------------------------------
{
  const T0 = 1700000000000, SPAN = 5000, R_STALE = T0 + 9999999;
  const syncMod = await reuseIndex();
  syncMod.resetTraceState();
  const piB = createMockPi();
  (syncMod.default ?? syncMod)(piB);
  const bashB = piB.tools.get("bash");
  const iso = (ms) => new Date(ms).toISOString();
  const mkCtx = (id, flags) => ({
    args: { command: "sleep 5" }, toolCallId: id,
    invalidate: () => {},
    lastComponent: undefined, state: {}, cwd: "/repo",
    executionStarted: true, argsComplete: true, isPartial: false,
    expanded: false, showImages: true, isError: false,
    ...flags,
  });
  await piB.handlers.get("session_start")[0]({}, {
    hasUI: true, ui: { setHiddenThinkingLabel() {} },
    sessionManager: { getEntries: () => [
      { type: "message", timestamp: iso(T0 - 9000), message: { role: "assistant", timestamp: T0, content: [{ type: "toolCall", id: "dur-bfill", name: "bash", args: { command: "sleep 5" } }] } },
      { type: "message", timestamp: iso(T0 + SPAN), message: { role: "toolResult", timestamp: T0 + SPAN, toolCallId: "dur-bfill", toolName: "bash", content: [{ type: "text", text: "slept 5" }] } },
    ] },
  });
  const res = { content: [{ type: "text", text: "slept 5" }] };
  bashB.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-bfill", { executionStarted: false }));
  bashB.renderResult(res, { expanded: false, isPartial: false }, theme, mkCtx("dur-bfill", { executionStarted: false }));
  // Pi component state poisoned at reload; flip visible and re-render.
  const piState = { startedAt: T0, endedAt: R_STALE };
  piB._hidden = false;
  bashB.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-bfill", { executionStarted: false, state: piState }));
  check("visible backfill upgrades stale Pi end", piState.endedAt === T0 + SPAN, JSON.stringify({ startedAt: piState.startedAt, endedAt: piState.endedAt }));
  bashB.renderResult(res, { expanded: false, isPartial: false }, theme, mkCtx("dur-bfill", { executionStarted: false, state: piState }));
  const visText = bashB.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-bfill", { executionStarted: false, state: piState })).render(100).join("");
  check("visible shows the true duration", visText.includes("Took 14.0s"), visText.slice(-400));
  // ...but with no entry stamps at all, Pi state is left alone.
  piB._hidden = true;
  const keepState = {};
  bashB.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-bfill-keep", { executionStarted: false, state: keepState }));
  keepState.endedAt = T0 + 2;
  bashB.renderCall({ command: "sleep 5" }, theme, mkCtx("dur-bfill-keep", { executionStarted: false, state: keepState }));
  const kept = syncMod.traceEntries.get("dur-bfill-keep");
  check("unstamped backfill keeps Pi stamps", keepState.endedAt === T0 + 2 && kept.endedAt === undefined, JSON.stringify({ startedAt: keepState.startedAt, endedAt: keepState.endedAt }));
}

  // 90. Skip reasons are real counters. Regression: "streaming" and
  // "ownprose" were missing from SkipReasons, so those paths incremented
  // undefined (NaN) and /collapse never reported the two most common reasons
  // a thinking stays mounted.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piR = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piR);
    const detach = mod;
    detach.resetDetachState?.();
    const bash = tools.get("bash");
    const t = { fg: (_c, text) => text, style: (text) => text, italic: (text) => text, bold: (text) => text };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (_k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo one" }, t, mk("sr1", { command: "echo one" }));
    bash.renderCall({ command: "echo two" }, t, mk("sr2", { command: "echo two" }));
    const mkRow = (message, label, streaming) => ({
      lastMessage: message, hiddenThinkingLabel: label, isStreaming: streaming,
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    });
    // Own prose after the thinking, with the message owning a tool in the run.
    const ownMsg = { role: "assistant", content: [
      { type: "thinking", thinking: "own prose plan" },
      { type: "text", text: "the prose" },
      { type: "toolCall", id: "sr1", name: "bash", arguments: {} },
    ], stopReason: "toolUse" };
    // Pi still streaming: stopReason pending, isStreaming true.
    const streamMsg = { role: "assistant", content: [
      { type: "thinking", thinking: "stream plan" },
      { type: "toolCall", id: "sr2", name: "bash", arguments: {} },
    ], stopReason: "pending" };
    const chat = {
      children: [mkRow(ownMsg, "own prose plan", false), mkRow(streamMsg, "stream plan", true)],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piR);
    check("streaming skip is a real counter", r.reasons.streaming === 1, JSON.stringify(r.reasons));
    check("own-prose skip is a real counter", r.reasons.ownprose === 1, JSON.stringify(r.reasons));
    check("skip counters are never NaN",
      Number.isFinite(r.reasons.streaming) && Number.isFinite(r.reasons.ownprose), String(r.reasons.streaming));
    check("diag names both skip causes",
      /streaming=1/.test(detach.detachDiag()) && /ownprose=1/.test(detach.detachDiag()), detach.detachDiag());
    detach.resetDetachState?.();
  }

  // 91. A history re-plan reassigns run ids. Stashed thinking state must move
  // with the entries: the row is already out of the tree, so a stale run id
  // means the preview disappears for good (no later pass can re-detach it).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piM = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piM);
    const detach = mod;
    detach.resetDetachState?.();
    const bash = tools.get("bash");
    const t = { fg: (_c, text) => text, style: (text) => text, italic: (text) => text, bold: (text) => text };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (_k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo remap" }, t, mk("rm1", { command: "echo remap" }));
    const msg = { role: "assistant", content: [
      { type: "thinking", thinking: "remap thought survives the plan" },
      { type: "toolCall", id: "rm1", name: "bash", arguments: {} },
    ], stopReason: "toolUse" };
    const row = { lastMessage: msg, hiddenThinkingLabel: "remap thought survives the plan",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    const chat = { children: [row],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piM);
    check("remap fixture detaches", r.detached === 1, JSON.stringify(r));
    const oldRun = mod.traceEntries.get("rm1").runId;
    check("thinking stashed under the old run", mod.runThinkingCount(oldRun) === 1, String(mod.runThinkingCount(oldRun)));
    mod.applyPlannedRuns([["rm1"]], false);
    const newRun = mod.traceEntries.get("rm1").runId;
    check("re-plan changes the run id", newRun !== oldRun, `${oldRun} -> ${newRun}`);
    check("thinking moved to the new run", mod.runThinkingCount(newRun) === 1, String(mod.runThinkingCount(newRun)));
    check("old run holds no thinking", mod.runThinkingCount(oldRun) === 0, String(mod.runThinkingCount(oldRun)));
    // A boundary after a re-plan must allocate a fresh id, never rewind onto
    // one a planned group already owns.
    await handlers.get("message_start")[0]({ message: { role: "user", content: [] } }, {});
    bash.renderCall({ command: "echo fresh" }, t, mk("rm-fresh", { command: "echo fresh" }));
    const freshRun = mod.traceEntries.get("rm-fresh").runId;
    check("new run id is monotonic", freshRun !== oldRun && freshRun !== newRun && freshRun > newRun, `${oldRun}/${newRun}/${freshRun}`);
    const comp = bash.renderCall({ command: "echo remap" }, t, mk("rm1", { command: "echo remap" }));
    openRun(comp);
    check("preview still renders after the re-plan",
      comp.render(100).map(plainText).some((l) => l.includes("remap thought")),
      JSON.stringify(comp.render(100).map(plainText)));
    detach.resetDetachState?.();
  }

  // 92. A failed row is visible while the run rests closed: opening every
  // block to find the failure defeats the one-line view.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piE = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piE);
    const bash = tools.get("bash");
    const mk = (id, args, isError) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: !!isError });
    bash.renderCall({ command: "echo ok" }, theme, mk("er1", { command: "echo ok" }));
    bash.renderCall({ command: "echo bad" }, theme, mk("er2", { command: "echo bad" }, true));
    const comp = bash.renderCall({ command: "echo ok" }, theme, mk("er1", { command: "echo ok" }));
    const header = comp.render(100)[0];
    check("closed header reports the failure", plainText(header).includes("1 error"), JSON.stringify(plainText(header)));
    check("failure part is styled as an error", header.includes("<error>1 error</>"), JSON.stringify(header));
  }

  // 93. Degenerate widths never overflow the host's clamp (Math.max(8, ...)
  // used to render 8 cells into a 4-cell pane).
  {
    const rowsLib = await loadRows("ts");
    const tuiLib = await jiti.import("@earendil-works/pi-tui");
    const { CollapsedLine } = rowsLib;
    const narrow = new CollapsedLine("<b>$ a-very-long-command</b>", "<dim>1.2k</>", 1, theme).render(4)[0];
    check("narrow row fits the width", tuiLib.visibleWidth(narrow) <= 4, `${tuiLib.visibleWidth(narrow)}: ${JSON.stringify(narrow)}`);
    const zero = new CollapsedLine("<b>ls</b>", "", 1, theme).render(0)[0];
    check("zero width renders empty", tuiLib.visibleWidth(zero) === 0, JSON.stringify(zero));
  }

  // 94. Run-level times: the footer mirrors the header, including elapsed
  // while a live run is open (the header is not on screen then). Expanded
  // thinking previews keep Pi's thinking style.
  {
    const mod = await reuseIndex();
    const T0 = 1700000000000;
    await withDateNow(T0, async () => {
      resetTrace = mod.resetTraceState ?? resetTrace;
      const tools = new Map();
      const handlers = new Map();
      const piL = {
        registerTool: (t) => tools.set(t.name, t),
        registerCommand: () => {},
        on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
        getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
      };
      (mod.default ?? mod)(piL);
      const detach = mod;
      detach.resetDetachState?.();
      const bash = tools.get("bash");
      const mk = (id, args, partial) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: !!partial,
        expanded: false, showImages: true, isError: false });
      const widgets = [];
      const ui = { setWidget: (_k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
      await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
      bash.renderCall({ command: "echo live" }, theme, mk("lv1", { command: "echo live" }, true));
      const msg = { role: "assistant", content: [
        { type: "thinking", thinking: `# Heading\n\nSome **bold** and \`code\`\n\n- one\n- two\n\n${"alpha ".repeat(60)}TAILWORD` },
        { type: "toolCall", id: "lv1", name: "bash", arguments: {} },
      ], stopReason: "toolUse" };
      const row = { lastMessage: msg, hiddenThinkingLabel: "alpha",
        updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
      const chat = { children: [row],
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
      mod.captureWalkerTui({ children: [chat] });
      detach.detachPass(piL);
      const comp = bash.renderCall({ command: "echo live" }, theme, mk("lv1", { command: "echo live" }, true));
      detach.traceEntries.get("lv1").startedAt = T0 - 5000;
      openRun(comp);
      const openLines = comp.render(100).map(plainText);
      const footer = openLines.find((l) => l.includes("Collapse")) ?? "";
      check("open live footer shows elapsed", /\b[1-9]\d*s\b/.test(footer), JSON.stringify(footer));
      // Click the thinking preview (the child right after the header): all
      // stashed thinking text expands, styled like Pi's thinking block.
      comp.children[1]?.onMouse?.({ type: "click", button: "left" });
      const expanded = comp.render(100).map(plainText).join("\n");
      check("expanded thinking shows the full text", expanded.includes("TAILWORD"), expanded.slice(-120));
      const styled = comp.render(100).join("\n");
      check("expanded thinking keeps the thinking style", styled.includes("thinkingText"), styled.slice(0, 120));
      check("expanded thinking renders markdown",
        styled.includes("mdHeading") && styled.includes("mdCode") &&
        !expanded.includes("**bold**") && !expanded.includes("# Heading"),
        styled.slice(0, 500));
      detach.resetDetachState?.();
    });
  }

  // 95. Whole-row detach removes the row exactly once (the leftover-spacer
  // cleanup used to call removeChild on an already-detached row).
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piW = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piW);
    const detach = mod;
    detach.resetDetachState?.();
    const bash = tools.get("bash");
    const t = { fg: (_c, text) => text, style: (text) => text, italic: (text) => text, bold: (text) => text };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (_k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo once" }, t, mk("on1", { command: "echo once" }));
    const msg = { role: "assistant", content: [
      { type: "thinking", thinking: "once only" },
      { type: "toolCall", id: "on1", name: "bash", arguments: {} },
    ], stopReason: "toolUse" };
    const row = { lastMessage: msg, hiddenThinkingLabel: "once only",
      contentContainer: { children: [] },
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; } };
    let removals = 0;
    const chat = { children: [row],
      removeChild(c) { removals++; const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); } };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piW);
    check("whole detach still detaches", r.detached === 1, JSON.stringify(r));
    check("whole detach removes the row once", removals === 1, String(removals));
    detach.resetDetachState?.();
  }

  // 96. Per-thinking expansion: clicking one preview expands only that
  // line. Regression: one run-wide flag expanded every thinking in the block.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piT = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piT);
    const detach = mod;
    detach.resetDetachState?.();
    const bash = tools.get("bash");
    const t = { fg: (_c, text) => text, style: (text) => text, italic: (text) => text, bold: (text) => text };
    const mk = (id, args) => ({ args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const widgets = [];
    const ui = { setWidget: (_k, f) => widgets.push(f), setHiddenThinkingLabel: () => {} };
    await handlers.get("session_start")[0]({}, { hasUI: true, ui, sessionManager: { getEntries: () => [] } });
    bash.renderCall({ command: "echo host" }, t, mk("th1", { command: "echo host" }));
    const textA = `${"q".repeat(200)}MIDDLEA${"z".repeat(200)}`;
    const textB = `${"r".repeat(200)}MIDDLEB${"y".repeat(200)}`;
    const mkRow = (text) => ({
      lastMessage: { role: "assistant", content: [{ type: "thinking", thinking: text }], stopReason: "stop" },
      hiddenThinkingLabel: "Thinking...",
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    });
    const rowA = mkRow(textA), rowB = mkRow(textB);
    const chat = {
      children: [{ toolCallId: "th1" }, rowA, rowB],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [chat] });
    const r = detach.detachPass(piT);
    check("two thinkings attach to one run", r.detached === 2, JSON.stringify(r));
    const comp = bash.renderCall({ command: "echo host" }, t, mk("th1", { command: "echo host" }));
    openRun(comp);
    const clicks = () => comp.children.filter((c) => c?.onMouse);
    const both = () => comp.render(100).map(plainText).join("\n");
    // Find the preview by its head: anchor placement may move it, and the
    // trace is rebuilt on every toggle.
    const clickPreview = (head) => {
      const at = comp.children.findIndex((c) => {
        try { return c.render(100).join("\n").includes(head); } catch { return false; }
      });
      if (at < 0) throw new Error(`preview not found: ${head}`);
      comp.children[at].onMouse({ type: "click", button: "left" });
    };
    check("previews start collapsed", !both().includes("MIDDLEA") && !both().includes("MIDDLEB"), both().slice(0, 120));
    clickPreview("q".repeat(20));
    const first = both();
    check("first click expands only its own thinking", first.includes("MIDDLEA") && !first.includes("MIDDLEB"), first.slice(-160));
    clickPreview("r".repeat(20));
    const second = both();
    check("second click expands the second independently", second.includes("MIDDLEA") && second.includes("MIDDLEB"), second.slice(-160));
    clickPreview("q".repeat(20));
    const closedFirst = both();
    check("collapsing the first leaves the second open", !closedFirst.includes("MIDDLEA") && closedFirst.includes("MIDDLEB"), closedFirst.slice(-160));
    clickPreview("r".repeat(20));
    const closedBoth = both();
    check("preview rows stay clickable after collapse",
      !closedBoth.includes("MIDDLEA") && !closedBoth.includes("MIDDLEB"), closedBoth.slice(-160));
    clickPreview("q".repeat(20));
    check("collapsed preview reopens on click", both().includes("MIDDLEA"), both().slice(-160));
    detach.resetDetachState?.();
  }

  // 97. Hidden run view reuse: the same Pi state + theme gets the same
  // component, so field updates (breathe pokes) do not rebuild the run. A
  // shared state object must still not lend one tool another tool's view.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piR = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piR);
    const bash = tools.get("bash");
    const t = { fg: (_c, text) => text, bg: (_c, text) => text, style: (text) => text, italic: (text) => text, bold: (text) => text };
    const mk = (id) => ({ args: { command: "echo 1" }, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false });
    const ctx = mk("reuse1");
    const first = bash.renderCall(ctx.args, t, ctx);
    const second = bash.renderCall(ctx.args, t, ctx);
    check("hidden run view reused", first === second, `${first === second}`);
    const other = mk("reuse2");
    other.state = ctx.state;
    const third = bash.renderCall(other.args, t, other);
    check("shared state does not lend another tool's view", third !== first, `${third === first}`);
    const themeB = { ...t, fg: (_c, text) => `<b>${text}</>` };
    const fourth = bash.renderCall(ctx.args, themeB, ctx);
    check("theme switch rebuilds the view", fourth !== first, `${fourth === first}`);
    check("reused view still paints", second.render(80).length === 1, JSON.stringify(second.render(80)));
  }

  // 98. A click after a re-plan opens the run the registry now assigns.
  // Regression: the cached view's header still captured the old run id, so
  // the click toggled a dead run and the next paint showed it closed.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piQ = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piQ);
    const bash = tools.get("bash");
    const t = { fg: (_c, text) => text, bg: (_c, text) => text, style: (text) => text, italic: (text) => text, bold: (text) => text };
    const ctx = { args: { command: "echo remap" }, toolCallId: "rp1", invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
      expanded: false, showImages: true, isError: false };
    const comp = bash.renderCall(ctx.args, t, ctx);
    comp.render(100);
    check("re-plan fixture starts closed", comp.children.length === 1, String(comp.children.length));
    mod.applyPlannedRuns([["rp1"]], false);
    comp.children[0].onMouse({ type: "click", button: "left" });
    comp.render(100);
    check("post-re-plan click opens header, row, and footer",
      comp.children.length === 3, String(comp.children.length));
    const lines = comp.render(100).map(plainText);
    check("post-re-plan open view has rows",
      lines.some((l) => l.includes("Collapse")) && lines.some((l) => l.includes("bash")) && lines.some((l) => l.includes("▾")),
      JSON.stringify(lines));
  }

  // 98b. A change in one run must not repaint an unrelated settled run.
  // Regression: the paint signature carried the global trace revision, so
  // every streaming delta repainted every run in the transcript.
  {
    const mod = await reuseIndex();
    mod.resetTraceState();
    const piI = createMockPi();
    (mod.default ?? mod)(piI);
    const read = piI.tools.get("read");
    const base = {
      invalidate() {},
      lastComponent: undefined,
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
    };
    const stateA = {};
    const stateB = {};
    const ctxA = { ...base, args: { path: "/a" }, toolCallId: "iso-a", state: stateA };
    const ctxB = { ...base, args: { path: "/b" }, toolCallId: "iso-b", state: stateB };
    const compA = read.renderCall(ctxA.args, theme, ctxA);
    read.renderCall(ctxB.args, theme, ctxB);
    mod.applyPlannedRuns([["iso-a"], ["iso-b"]]);
    check("repaint fixture has two runs",
      mod.traceEntries.get("iso-a").runId !== mod.traceEntries.get("iso-b").runId,
      `${mod.traceEntries.get("iso-a").runId}/${mod.traceEntries.get("iso-b").runId}`);
    compA.render(100);
    const compB = stateB.collapseTrace;
    compB.render(100);
    const before = compA.children[0];
    read.renderResult(textResult(20), { expanded: false, isPartial: false }, theme, ctxB);
    compA.render(100);
    check("unrelated settled run is not repainted", compA.children[0] === before,
      `${compA.children.length} children`);
  }

  // 98c. Compaction prunes rows that are no longer in the context. Without
  // this, every compacted-away entry kept its args/results/thinking text
  // (and the old UI components stayed reachable) for the process lifetime.
  {
    const mod = await reuseIndex();
    mod.resetTraceState();
    const piC = createMockPi();
    (mod.default ?? mod)(piC);
    const read = piC.tools.get("read");
    const ctxBase = {
      invalidate() {},
      lastComponent: undefined,
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
    };
    read.renderCall({ path: "/old" }, theme, { ...ctxBase, args: { path: "/old" }, toolCallId: "cmp-old", state: {} });
    read.renderCall({ path: "/keep" }, theme, { ...ctxBase, args: { path: "/keep" }, toolCallId: "cmp-keep", state: {} });
    const keep = {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "cmp-keep", name: "read", arguments: { path: "/keep" } }],
      },
    };
    const handler = (piC.handlers.get("session_compact") ?? [])[0];
    check("session_compact handler registered", typeof handler === "function");
    handler({}, { sessionManager: { buildContextEntries: () => [keep] } });
    check("compaction drops rows outside the context", !mod.traceEntries.has("cmp-old"),
      [...mod.traceEntries.keys()].join(","));
    check("compaction keeps rows still in the context", mod.traceEntries.has("cmp-keep"),
      [...mod.traceEntries.keys()].join(","));
  }

  // 98d. `/new` has no context entries. It must prune the previous
  // session's registry instead of treating "empty" as the pre-render resume
  // window (which leaked args/thinking text and merged next history).
  {
    const mod = await reuseIndex();
    mod.resetTraceState();
    const piN = createMockPi();
    (mod.default ?? mod)(piN);
    const read = piN.tools.get("read");
    read.renderCall({ path: "/old-session" }, theme, {
      args: { path: "/old-session" }, toolCallId: "new-old", invalidate() {},
      lastComponent: undefined, state: {}, cwd: "/repo", executionStarted: true,
      argsComplete: true, isPartial: false, expanded: false, showImages: true, isError: false,
    });
    check("new-session fixture has a row", mod.traceEntries.has("new-old"));
    const start = (piN.handlers.get("session_start") ?? [])[0];
    start({ reason: "new" }, {
      hasUI: false,
      sessionManager: { buildContextEntries: () => [], getEntries: () => [] },
    });
    check("empty /new branch prunes the old registry", !mod.traceEntries.has("new-old"),
      [...mod.traceEntries.keys()].join(","));
  }

  // 98e. If Pi renames thinkingVisibilityOverrides, detach must fail closed:
  // an unknown override map could hide a thinking the user expanded.
  {
    const mod = await reuseIndex();
    mod.resetTraceState();
    const piV = createMockPi();
    (mod.default ?? mod)(piV);
    const bash = piV.tools.get("bash");
    const base = { invalidate() {}, lastComponent: undefined, cwd: "/repo",
      executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false };
    bash.renderCall({ command: "echo x" }, theme, {
      ...base, args: { command: "echo x" }, toolCallId: "ov1", state: {},
    });
    const message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret" },
        { type: "toolCall", id: "ov1", name: "bash", arguments: {} },
      ],
      stopReason: "toolUse",
    };
    const row = {
      constructor: { name: "AssistantMessageComponent" },
      lastMessage: message,
      hiddenThinkingLabel: "secret",
      updateContent() {},
      setHiddenThinkingLabel(label) { row.hiddenThinkingLabel = label; },
    };
    const chat = {
      children: [row, { toolCallId: "ov1" }],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [chat] });
    const result = mod.detachPass(piV, {
      getEntries: () => [{ id: "m1", type: "message", message }],
    });
    check("missing override map fails closed", result.detached === 0 && result.reasons.unsafe >= 1,
      JSON.stringify(result));
    check("fail-closed leaves the row mounted", chat.children.includes(row),
      String(chat.children.length));
  }

  // 99. A row's first render must not clobber its standalone label.
  // Regression: maybeRelabel wrote the preview on the first render after the
  // rail was installed even when detachPass had marked the thinking
  // standalone, so a resumed mixed message (thinking + prose + tool) showed a
  // run preview where live showed `>1 thinking`.
  {
    const labelsLib = await loadLabels();
    const columns = preserveColumns();
    columns.set(100);
    try {
    const pi = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const message = {
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "alpha ".repeat(40) },
        { type: "text", text: "prose after thinking" },
      ],
    };
    const row = {
      lastMessage: message,
      hiddenThinkingLabel: "Thinking...",
      isStreaming: false,
      outputPad: 1,
      setHiddenThinkingLabel(label) { row.hiddenThinkingLabel = label; },
      updateContent() {},
      render() { return [row.hiddenThinkingLabel]; },
    };
    labelsLib.captureWalkerTui({ children: [row] });
    labelsLib.setStandaloneThinking(message, true);
    labelsLib.reconcileThinkingLabels(pi);
    check("standalone label written", /^▸1 thinking\b/.test(row.hiddenThinkingLabel), JSON.stringify(row.hiddenThinkingLabel));
    row.render(100);
    check("first render keeps the standalone label", /^▸1 thinking\b/.test(row.hiddenThinkingLabel), JSON.stringify(row.hiddenThinkingLabel));
    columns.set(80);
    row.render(80);
    check("resize keeps the standalone label", /^▸1 thinking\b/.test(row.hiddenThinkingLabel), JSON.stringify(row.hiddenThinkingLabel));
    } finally {
      columns.restore();
    }
  }

  // 100. Live marker/time grammar. A run is one block in every state:
  // a call being written spins the resting header; an open run always
  // shows the down arrow and spins the active rows; the header time spans
  // the first call write through the last result; a singleton is not a
  // special case; the footer reuses the header's exact clock.
  {
    const mod = await reuseIndex();
    const piX = createMockPi();
    (mod.default ?? mod)(piX);
    const bash = piX.tools.get("bash");
    const realNow = Date.now;
    let now = 1700000000000;
    Date.now = () => now;
    try {
      let invalidated = 0;
      const ctx = {
        args: { command: "echo live" }, toolCallId: "grammar1",
        invalidate: () => { invalidated++; }, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: false,
        // Pi can still be writing the arguments before its partial flag
        // flips; the header must already be live.
        argsComplete: false, isPartial: false, expanded: false,
        showImages: true, isError: false,
      };
      const doneCtx = { ...ctx, executionStarted: true, argsComplete: true, isPartial: false };
      const comp = (c = ctx) => bash.renderCall(c.args, theme, c);
      const closed = comp().render(100).map(plainText);
      check("call being written rests as one spinning header",
        closed.length === 1 && /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(closed[0]) && closed[0].includes("1 bash"),
        JSON.stringify(closed));
      now += 3000;
      const elapsed = comp().render(100).map(plainText);
      check("collapsed header times from the call write start",
        elapsed[0].includes("3s"), JSON.stringify(elapsed));
      openRun(comp());
      const open = comp().render(100).map(plainText);
      check("open live header keeps the down arrow",
        open[0].startsWith("▾") && open[0].includes("1 bash"), JSON.stringify(open));
      check("open live row spins",
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(open[1]), JSON.stringify(open));
      const lastToken = (line) => line.trimEnd().split(/\s+/).pop();
      check("footer reuses the header clock",
        lastToken(open[0]) === lastToken(open[2]) && /\d/.test(lastToken(open[0]) ?? ""),
        `${lastToken(open[0])} vs ${lastToken(open[2])}`);
      now += 2000;
      bash.renderResult(textResult(120), { expanded: false, isPartial: false }, theme, doneCtx);
      const doneOpen = comp(doneCtx).render(100).map(plainText);
      check("open completed run still shows the down arrow",
        doneOpen[0].startsWith("▾"), JSON.stringify(doneOpen));
      check("header spans call write through the final result",
        doneOpen[0].includes("5s"), JSON.stringify(doneOpen[0]));
      comp(doneCtx).children[comp(doneCtx).children.length - 1]
        .onMouse({ type: "click", button: "left" });
      const doneClosed = comp(doneCtx).render(100).map(plainText);
      check("singleton completed tool rests as one header",
        doneClosed.length === 1 && doneClosed[0].startsWith("▸") && doneClosed[0].includes("5s"),
        JSON.stringify(doneClosed));
      check("completed header drops the spinner",
        !/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(doneClosed[0]), JSON.stringify(doneClosed));
    } finally {
      Date.now = realNow;
    }
  }

  // 101. An explicit run collapse resets row depth. Reopening shows the
  // run's one-line rows again, not the stock cell the user had opened.
  {
    const mod = await reuseIndex();
    const piX = createMockPi();
    (mod.default ?? mod)(piX);
    const bash = piX.tools.get("bash");
    const ctx = {
      args: { command: "echo reset" }, toolCallId: "reset1",
      invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true,
      argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false,
    };
    const comp = () => bash.renderCall(ctx.args, theme, ctx);
    bash.renderCall(ctx.args, theme, ctx);
    bash.renderResult(textResult(40), { expanded: false, isPartial: false }, theme, ctx);
    openRun(comp());
    clickFirstRow(comp());
    const opened = comp().render(100);
    check("row opens to its stock cell", opened.length > 3, `${opened.length}`);
    comp().children[comp().children.length - 1].onMouse({ type: "click", button: "left" });
    // Commit the close before the helper decides whether to click again.
    comp().render(100);
    openRun(comp());
    const reopened = comp().render(100).map(plainText);
    check("reopening restores one-line rows",
      reopened.length === 3 && reopened[1].startsWith("▏") && reopened[1].includes("echo reset"),
      JSON.stringify(reopened));
  }

  // 102. outputPad 0 still shows the header/footer arrows; only data rows
  // keep starting on column 1.
  {
    const mod = await reuseIndex();
    const piX = createMockPi();
    piX._pad = 0;
    (mod.default ?? mod)(piX);
    const bash = piX.tools.get("bash");
    const ctx = {
      args: { command: "echo pad0" }, toolCallId: "pad0",
      invalidate: () => {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true,
      argsComplete: true, isPartial: false, expanded: false,
      showImages: true, isError: false,
    };
    const comp = () => bash.renderCall(ctx.args, theme, ctx);
    openRun(comp());
    const lines = comp().render(100).map(plainText);
    check("pad 0 header keeps the arrow", lines[0].startsWith("▾"), JSON.stringify(lines[0]));
    check("pad 0 data row starts on column 1", lines[1].startsWith("$"), JSON.stringify(lines[1]));
    check("pad 0 footer keeps the arrow", lines[2].startsWith("▴") && lines[2].includes("Collapse"), JSON.stringify(lines[2]));
  }

  // 103. A live row opened into its stock cell must not stop the header
  // clock/wheel: the breathe tick still pokes the run.
  {
    const mod = await reuseIndex();
    const piX = createMockPi();
    (mod.default ?? mod)(piX);
    const bash = piX.tools.get("bash");
    let invalidated = 0;
    const ctx = {
      args: { command: "sleep 1" }, toolCallId: "breathe-open",
      invalidate: () => { invalidated++; }, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true,
      argsComplete: true, isPartial: true, expanded: false,
      showImages: true, isError: false,
    };
    const comp = () => bash.renderCall(ctx.args, theme, ctx);
    openRun(comp());
    clickFirstRow(comp());
    const before = invalidated;
    mod.breatheTick(piX);
    check("breathe pokes a live run with an open row", invalidated > before, `${before} -> ${invalidated}`);
  }

  // 104. A streaming thinking row is live in the run, so a collapsed header
  // spins and an open run spins the thinking line while the header keeps
  // its arrow.
  {
    const mod = await reuseIndex();
    const piX = createMockPi();
    (mod.default ?? mod)(piX);
    const bash = piX.tools.get("bash");
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const ctx = {
        args: { command: "echo think" }, toolCallId: "think-live",
        invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true,
        argsComplete: true, isPartial: false, expanded: false,
        showImages: true, isError: false,
      };
      const comp = () => bash.renderCall(ctx.args, theme, ctx);
      comp();
      const msg = {
        role: "assistant", timestamp: now - 2000, stopReason: "pending",
        content: [
          { type: "thinking", thinking: "live thought" },
          { type: "toolCall", id: "think-live", name: "bash", arguments: {} },
        ],
      };
      const row = {
        lastMessage: msg, hiddenThinkingLabel: "Thinking...", isStreaming: true,
        updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
      };
      const chat = {
        children: [row],
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
      };
      mod.captureWalkerTui({ children: [chat] });
      mod.detachPass(piX);
      const closed = comp().render(100).map(plainText);
      check("collapsed thinking-only activity spins the header",
        closed.length === 1 && /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(closed[0]) && closed[0].includes("1 thinking"),
        JSON.stringify(closed));
      check("collapsed thinking header times the thinking start",
        closed[0].includes("2s"), JSON.stringify(closed[0]));
      openRun(comp());
      const open = comp().render(100).map(plainText);
      check("open thinking run keeps the down arrow", open[0].startsWith("▾"), JSON.stringify(open));
      check("streaming thinking row spins",
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(open[1]), JSON.stringify(open));
      // Opening the thinking preview and then closing the run resets the
      // per-line depth just like a tool row: reopening starts one-line.
      comp().children[1].onMouse({ type: "click", button: "left" });
      comp().render(100);
      comp().children[0].onMouse({ type: "click", button: "left" });
      comp().render(100);
      openRun(comp());
      const reopened = comp().render(100).map(plainText);
      check("closing the run resets an open thinking preview",
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(reopened[1]), JSON.stringify(reopened));
      // Completing the thinking extends the block through its own end: the
      // tool sits at now, the thinking started 2s earlier and ran 6s.
      msg.stopReason = "stop";
      msg.durationMs = 6000;
      row.isStreaming = false;
      mod.detachPass(piX);
      const finished = comp().render(100).map(plainText);
      check("thinking tail extends the header span",
        finished[0].startsWith("▾") && finished[0].includes("6s"),
        JSON.stringify(finished));
      comp().children[0].onMouse({ type: "click", button: "left" });
      const finishedClosed = comp().render(100).map(plainText);
      check("finished thinking block closes with the final span",
        finishedClosed.length === 1 && finishedClosed[0].startsWith("▸") && finishedClosed[0].includes("6s"),
        JSON.stringify(finishedClosed));
    } finally {
      Date.now = realNow;
      mod.resetDetachState?.();
    }
  }

  // 105. Standalone thinking labels are collapsed blocks too: a streaming
  // one spins, a finished one keeps the static marker and final time.
  {
    const labelsLib = await loadLabels();
    const live = labelsLib.standaloneThinkingLabel(1, 2000, 100, true);
    check("standalone streaming thinking spins",
      /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]1 thinking\b/.test(live) && live.includes("2s"), JSON.stringify(live));
    const done = labelsLib.standaloneThinkingLabel(1, 2000, 100, false);
    check("standalone finished thinking keeps the marker",
      done.startsWith("▸1 thinking") && done.includes("2s"), JSON.stringify(done));
  }

  // 105b. Pi coalesces adjacent thinking blocks into one hidden label, so
  // the standalone block counts one run, not one per block.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const now = 1700000000000;
    try {
      const msg = {
        role: "assistant", timestamp: now, stopReason: "pending",
        content: [
          { type: "thinking", thinking: "first half" },
          { type: "thinking", thinking: "second half" },
        ],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, true);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.reconcileStreamingLabel(piS, msg, now);
      const rendered = plainText(row.render(100).join("\n"));
      check("adjacent thinking blocks are one run",
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]1 thinking\b/.test(rendered.trim()) && !rendered.includes("2 thinking"),
        JSON.stringify(rendered.slice(0, 160)));
    } finally {
      labelsLib.resetLabelsState();
    }
  }

  // 106. A latest streaming thinking with no host is already a collapsed
  // block: spinner, `1 thinking`, elapsed time. It must not show the live
  // text preview that belongs inside an opened run.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const msg = {
        role: "assistant", timestamp: now - 32000, stopReason: "pending",
        content: [{ type: "thinking", thinking: "secret reasoning ".repeat(80) }],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, true);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.reconcileStreamingLabel(piS, msg, now);
      const streamedLines = row.render(100).map(plainText);
      const rendered = streamedLines.join("\n");
      check("streaming thinking keeps the blank line above its block",
        streamedLines[0] === "", JSON.stringify(streamedLines.slice(0, 3)));
      check("latest streaming thinking is a collapsed block",
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]1 thinking\b/.test(rendered.trim()) && rendered.includes("32s"),
        JSON.stringify(rendered.slice(0, 160)));
      check("latest streaming thinking hides its preview text",
        !rendered.includes("secret reasoning"), JSON.stringify(rendered.slice(0, 160)));
      // The poll and a resize render must preserve the block, not resurrect
      // the preview label.
      labelsLib.reconcileThinkingLabels(piS);
      const polled = plainText(row.render(100).join("\n"));
      check("poll keeps the streaming block",
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]1 thinking\b/.test(polled.trim()) && !polled.includes("secret reasoning"),
        JSON.stringify(polled.slice(0, 160)));
    } finally {
      Date.now = realNow;
    }
  }

  // 107. Clicking a standalone thinking header opens the same block shape as
  // a run: header, one-line preview with its size, and a footer. The preview
  // is not the full thinking; clicking it expands the text, and the footer
  // collapses the block again.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const thinking = "# HEAD " + "stuff here ".repeat(320) + "TAIL";
      const msg = {
        role: "assistant", timestamp: now - 22000, stopReason: "stop", durationMs: 22000,
        content: [{ type: "thinking", thinking }],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, false);
      labelsLib.setActiveTheme(theme);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.setStandaloneThinking(msg, true);
      labelsLib.reconcileThinkingLabels(piS);

      const click = (y, height) => row.handleMouse({
        type: "click", button: "left", y, width: 100, height,
      });
      const closed = row.render(100).map(plainText);
      check("standalone header is one line below the blank spacer",
        closed.length === 2 && closed[0] === "" &&
        closed[1].startsWith("▸1 thinking") && closed[1].includes("22s"),
        JSON.stringify(closed));

      click(1, 2);
      const opened = row.render(100).map(plainText);
      check("standalone header opens a block",
        opened.length === 4 && opened[0] === "" && opened[1].startsWith("▾1 thinking") &&
        opened[2].startsWith("▏") && /\d\.\dk\s*$/.test(opened[2]) &&
        opened[3].startsWith("▴Collapse"), JSON.stringify(opened));
      check("standalone block starts with a middle-truncated preview",
        opened[2].includes("HEAD") && opened[2].includes("…") && opened[2].length <= 100,
        JSON.stringify(opened[2]));

      click(2, 4);
      const expandedLines = row.render(100);
      const expanded = expandedLines.map(plainText);
      check("clicking the preview expands the thinking text",
        expanded.length > 4 && expanded.some((line) => line.includes("TAIL")) &&
        expanded[expanded.length - 1].startsWith("▴Collapse"), JSON.stringify(expanded.slice(0, 4)));
      check("standalone expanded thinking renders markdown",
        expandedLines.join("\n").includes("mdHeading"), JSON.stringify(expanded.slice(0, 4)));

      click(expanded.length - 1, expanded.length);
      const reclosing = row.render(100).map(plainText);
      check("the footer collapses the standalone block",
        reclosing.length === 2 && reclosing[0] === "" &&
        reclosing[1].startsWith("▸1 thinking"), JSON.stringify(reclosing));
    } finally {
      Date.now = realNow;
      labelsLib.setActiveTheme(undefined);
    }
  }

  // 108. The standalone block opens through the REAL TUI dispatch path,
  // not only via a direct row.handleMouse() call. Container/MouseRegion
  // coordinates are the layer that can silently break on a Pi upgrade.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const tui = await jiti.import("@earendil-works/pi-tui");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const now = 1700000000000;
    const msg = {
      role: "assistant", timestamp: now - 3000, stopReason: "stop", durationMs: 3000,
      content: [{ type: "thinking", thinking: "dispatch body ".repeat(80) }],
    };
    const row = new agent.AssistantMessageComponent(
      undefined, true, undefined, "Thinking...", 1, [],
    );
    row.updateContent(msg, false);
    labelsLib.setActiveTheme(theme);
    labelsLib.captureWalkerTui({ children: [row] });
    labelsLib.setStandaloneThinking(msg, true);
    labelsLib.reconcileThinkingLabels(piS);
    const container = new tui.Container();
    container.addChild(row);
    container.render(100);
    const handled = container.handleMouse({
      type: "click", button: "left", x: 0, y: 1, width: 100, height: 2,
    });
    const opened = row.render(100).map(plainText);
    check("real Container dispatch opens the standalone block",
      handled?.handled === true && opened.length === 4 && opened[0] === "" &&
      opened[1].startsWith("▾1 thinking") &&
      opened[3].startsWith("▴Collapse"), JSON.stringify({ handled, opened }));
    labelsLib.setActiveTheme(undefined);
  }

  // 108b. A final message copy must not turn the finished standalone block
  // back into Pi's stock hidden label: its label is the block's ownership
  // proof, so a click still opens the header/preview/footer shape.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const msg = {
        role: "assistant", timestamp: now - 13000, stopReason: "pending",
        content: [{ type: "thinking", thinking: "finished block body ".repeat(80) }],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, true);
      labelsLib.setActiveTheme(theme);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.setStandaloneThinking(msg, true);
      labelsLib.reconcileThinkingLabels(piS);
      // Pi's message_end path hands the row a fresh final message object.
      const finalMsg = { ...msg, stopReason: "stop", durationMs: 13000 };
      row.updateContent(finalMsg, false);
      labelsLib.reconcileThinkingLabels(piS);
      const closed = row.render(100).map(plainText);
      check("finished copy keeps the standalone label",
        closed.length === 2 && closed[1].startsWith("▸1 thinking") && closed[1].includes("13s"),
        JSON.stringify(closed));
      row.handleMouse({ type: "click", button: "left", y: 1, width: 100, height: closed.length });
      const opened = row.render(100).map(plainText);
      check("finished copy still opens the block shape",
        opened.length === 4 && opened[1].startsWith("▾1 thinking") &&
        opened[2].startsWith("▏") && opened[3].startsWith("▴Collapse"),
        JSON.stringify(opened));
      check("finished copy shows a preview, not the full text",
        opened[2].includes("…") && /\d\.\dk\s*$/.test(opened[2]) && opened[2].length <= 100,
        JSON.stringify(opened[2]));
    } finally {
      Date.now = realNow;
      labelsLib.setActiveTheme(undefined);
    }
  }

  // 108c. If a row's own handleMouse shadow is missing (a historical row, or
  // a Pi rebuild that replaced it), the stock dispatch still reaches the
  // hidden-label MouseRegion. That callback must open our block, not Pi's
  // native full-text expansion.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const msg = {
        role: "assistant", timestamp: now - 13000, stopReason: "stop", durationMs: 13000,
        content: [{ type: "thinking", thinking: "stock dispatch body ".repeat(80) }],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, false);
      labelsLib.setActiveTheme(theme);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.setStandaloneThinking(msg, true);
      labelsLib.reconcileThinkingLabels(piS);
      // Simulate the historical row whose instance shadow was never applied
      // (or was replaced): dispatch falls through Container -> MouseRegion.
      delete row.handleMouse;
      const closed = row.render(100).map(plainText);
      row.handleMouse({ type: "click", button: "left", y: 1, width: 100, height: closed.length });
      const opened = row.render(100).map(plainText);
      check("stock row dispatch opens the block shape",
        opened.length === 4 && opened[1].startsWith("▾1 thinking") &&
        opened[2].startsWith("▏") && opened[3].startsWith("▴Collapse"),
        JSON.stringify(opened));
      check("stock row dispatch shows a preview, not the full text",
        opened[2].includes("…") && /\d\.\dk\s*$/.test(opened[2]) && opened[2].length <= 100,
        JSON.stringify(opened[2]));
    } finally {
      Date.now = realNow;
      labelsLib.setActiveTheme(undefined);
    }
  }

  // 108d. A Pi rebuild can replace both instance shadows while the rail
  // marker stays. The next label click must reinstall them, not trust the
  // marker and leave the stock full-text handler in place.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const msg = {
        role: "assistant", timestamp: now - 13000, stopReason: "stop", durationMs: 13000,
        content: [{ type: "thinking", thinking: "rebuilt rail body ".repeat(80) }],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, false);
      const stockRender = row.render;
      const stockHandle = row.handleMouse;
      labelsLib.setActiveTheme(theme);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.setStandaloneThinking(msg, true);
      labelsLib.reconcileThinkingLabels(piS);
      // Simulate Pi replacing the instance shadows; the rail symbol remains.
      row.render = stockRender;
      row.handleMouse = stockHandle;
      const closed = row.render(100).map(plainText);
      row.handleMouse({ type: "click", button: "left", y: 1, width: 100, height: closed.length });
      const opened = row.render(100).map(plainText);
      check("replaced rail shadows reinstall on click",
        opened.length === 4 && opened[1].startsWith("▾1 thinking") &&
        opened[3]?.startsWith("▴Collapse"), JSON.stringify(opened));
    } finally {
      Date.now = realNow;
      labelsLib.setActiveTheme(undefined);
    }
  }

  // 109. Production theme wiring: session_start stores ctx.ui, and the
  // standalone block reads the live theme through that provider. Test 107
  // injects setActiveTheme directly, which cannot catch a broken noteTheme.
  {
    const mod = await reuseIndex();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = createMockPi();
    (mod.default ?? mod)(piS);
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    const row = new agent.AssistantMessageComponent(
      undefined, true, undefined, "Thinking...", 1, [],
    );
    const msg = {
      role: "assistant", timestamp: now - 2000, stopReason: "stop", durationMs: 2000,
      content: [{ type: "thinking", thinking: "provider theme body" }],
    };
    row.updateContent(msg, false);
    let currentTheme = theme;
    const ui = {
      get theme() { return currentTheme; },
      setWidget() {},
      setHiddenThinkingLabel() {},
      requestRender() {},
      notify() {},
    };
    try {
      await piS.handlers.get("session_start")[0]({}, {
        hasUI: true, ui, sessionManager: { getBranch: () => [] },
      });
      mod.captureWalkerTui({ children: [row] });
      mod.setStandaloneThinking(msg, true);
      mod.reconcileThinkingLabels(piS);
      const rendered = row.render(100).join("\n");
      check("production theme provider reaches the standalone block",
        rendered.includes("<thinkingText>") && rendered.includes("<dim>2s</>"),
        JSON.stringify(rendered.slice(0, 180)));
      currentTheme = { ...theme, fg: (color, text) => `<v2:${color}>${text}</>` };
      const switched = row.render(100).join("\n");
      check("standalone block follows a live ctx.ui.theme change",
        switched.includes("<v2:thinkingText>") && switched.includes("<v2:dim>") &&
          !switched.includes("<thinkingText>"),
        JSON.stringify(switched.slice(0, 180)));
    } finally {
      Date.now = realNow;
      mod.setThemeProvider(undefined);
    }
  }

  // 110. Session shutdown clears only this activation's slots and timers,
  // even when a newer activation shares the module instance.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piA = createMockPi();
    factory(piA);
    const piB = createMockPi();
    factory(piB);
    const g = globalThis;
    const WRAP = "__collapseWrapTool";
    const POLL = "__collapsePollTick";
    const BREATHE = "__collapseBreatheTick";
    const wrapB = g[WRAP];
    const pollB = g[POLL]?.timer;
    const breatheB = g[BREATHE]?.timer;
    check("activation installs wrap slot", typeof wrapB === "function", typeof wrapB);
    check("activation installs poll timer", !!pollB, typeof pollB);
    check("activation installs breathe timer", !!breatheB, typeof breatheB);
    piA.handlers.get("session_shutdown")?.[0]?.();
    check("older shutdown keeps the newer wrap slot", g[WRAP] === wrapB, typeof g[WRAP]);
    check("older shutdown keeps the newer poll timer", g[POLL]?.timer === pollB, typeof g[POLL]);
    check("older shutdown keeps the newer breathe timer", g[BREATHE]?.timer === breatheB, typeof g[BREATHE]);
    piB.handlers.get("session_shutdown")?.[0]?.();
    check("shutdown clears wrap slot", !(WRAP in g), typeof g[WRAP]);
    check("shutdown clears poll timer", !(POLL in g), typeof g[POLL]);
    check("shutdown clears breathe timer", !(BREATHE in g), typeof g[BREATHE]);
  }

  // 111. History timing upgrades are observable: they must repair a stamped
  // entry immediately (even before the next renderCall) and bump its run so
  // an already-painted header is not left with the reload-age duration.
  {
    const traceLib = await loadTrace("ts");
    traceLib.resetTraceState();
    const T0 = 1700000000000;
    const entry = traceLib.traceUpsert("bash", "timing-upgrade", { name: "bash" });
    traceLib.traceSync(entry, { command: "sleep 5" }, { executionStarted: true, isPartial: true });
    traceLib.traceSync(entry, { command: "sleep 5" }, { executionStarted: true, isPartial: false }, undefined, { content: [] });
    const beforeRev = traceLib.runRevision(entry.runId);
    check("fallback stamps cover both ends",
      entry.startedAtSrc === "fallback" && entry.endedAtSrc === "fallback",
      `${entry.startedAtSrc}/${entry.endedAtSrc}`);
    traceLib.noteHistoryTimings(new Map([["timing-upgrade", { startedAt: T0, endedAt: T0 + 5000 }]]));
    check("noteHistoryTimings upgrades an existing entry",
      entry.startedAt === T0 && entry.endedAt === T0 + 5000 &&
        entry.startedAtSrc === "history" && entry.endedAtSrc === "history",
      JSON.stringify({ startedAt: entry.startedAt, endedAt: entry.endedAt, s: entry.startedAtSrc, e: entry.endedAtSrc }));
    check("history upgrade bumps the run revision",
      traceLib.runRevision(entry.runId) > beforeRev,
      `${beforeRev} -> ${traceLib.runRevision(entry.runId)}`);
    // A traceSync transition that adopts history (including healing a replay
    // artifact when executionStarted is false) must report changed and bump.
    traceLib.noteHistoryTimings(new Map([["timing-late", { startedAt: T0, endedAt: T0 + 5000 }]]));
    const late = traceLib.traceUpsert("bash", "timing-late", { name: "bash" });
    const lateRev = traceLib.runRevision(late.runId);
    const changed = traceLib.traceSync(late, { command: "sleep 5" }, {
      executionStarted: false, isPartial: false, state: { endedAt: T0 + 9999 },
    }, undefined, { content: [] });
    check("history adoption reports changed", changed === true, String(changed));
    check("history adoption bumps in traceSync",
      traceLib.runRevision(late.runId) > lateRev &&
        late.startedAt === T0 && late.endedAt === T0 + 5000 &&
        late.startedAtSrc === "history" && late.endedAtSrc === "history",
      `${lateRev} -> ${traceLib.runRevision(late.runId)} ${JSON.stringify({ s: late.startedAt, e: late.endedAt, ss: late.startedAtSrc, es: late.endedAtSrc })}`);
  }

  // 112. applyPlannedRuns must not lose the owner poke handles it clears:
  // remapping existing pokes lets a re-plan repaint moved owners immediately.
  {
    const traceLib = await loadTrace("ts");
    traceLib.resetTraceState();
    const entry = traceLib.traceUpsert("bash", "poke-survive", { name: "bash" });
    const oldRun = entry.runId;
    let pokes = 0;
    traceLib.traceOwnerPoke.set(oldRun, () => { pokes++; });
    traceLib.applyPlannedRuns([["poke-survive"]]);
    const newRun = entry.runId;
    check("re-plan reassigns to a fresh run", newRun !== oldRun, `${oldRun} -> ${newRun}`);
    check("re-plan preserves the owner poke under its new run",
      traceLib.traceOwnerPoke.has(newRun), [...traceLib.traceOwnerPoke.keys()].join(","));
    traceLib.tracePokeOwner(newRun);
    check("remapped poke reaches the owner", pokes === 1, String(pokes));
  }

  // 113. Expanded inline preview: clicks below the spliced span are translated
  // back to Pi's native child coordinates instead of hitting the wrong row.
  // Prose before the thinking keeps this row on the native inline path.
  {
    const labelsLib = await loadLabels();
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(80);
    const realNow = Date.now;
    const now = 1700000000000;
    Date.now = () => now;
    try {
      const text = "line one\nline two\nline three\nline four";
      const msg = {
        role: "assistant", timestamp: now - 1000, stopReason: "stop", durationMs: 1000,
        content: [{ type: "text", text: "prose line" }, { type: "thinking", thinking: text }],
      };
      const textNode = { text: "Thinking...", setText(v) { this.text = v; } };
      const labelRegion = {
        onMouse() { return undefined; },
        child: textNode,
      };
      let captured;
      const row = {
        lastMessage: msg,
        hiddenThinkingLabel: "Thinking...",
        outputPad: 1,
        isStreaming: false,
        contentContainer: { children: [labelRegion] },
        updateContent() {},
        setHiddenThinkingLabel(label) { row.hiddenThinkingLabel = label; },
        render() {
          return ["", " " + row.hiddenThinkingLabel, " prose line"];
        },
        handleMouse(event) { captured = event; return { handled: true }; },
      };
      labelsLib.setActiveTheme(theme);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.setStandaloneThinking(msg, true);
      labelsLib.reconcileThinkingLabels(piS);
      const closed = row.render(80).map(plainText);
      // First click opens the preview; second click expands the full text.
      row.handleMouse({ type: "click", button: "left", x: 0, y: 1, width: 80, height: closed.length });
      const preview = row.render(80).map(plainText);
      check("inline preview replaces the label line",
        preview.some((line) => line.includes("line one")) && preview.length === 3,
        JSON.stringify(preview));
      // Click the swapped preview line (same y as the label) to expand.
      row.handleMouse({ type: "click", button: "left", x: 0, y: 1, width: 80, height: preview.length });
      const expanded = row.render(80);
      const labelLine = expanded.findIndex((line) => plainText(line).includes("line one"));
      const proseLine = expanded.findIndex((line) => plainText(line).includes("prose line"));
      check("inline expansion grows the row", labelLine >= 0 && proseLine > labelLine + 1,
        JSON.stringify(expanded.map(plainText)));
      const nativeProseY = 2; // native layout: spacer, label, prose
      captured = undefined;
      row.handleMouse({ type: "click", button: "left", x: 0, y: proseLine, width: 80, height: expanded.length });
      check("click below expanded inline text routes to the native child",
        captured?.y === nativeProseY, JSON.stringify({ captured, proseLine }));
    } finally {
      Date.now = realNow;
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 113b. Inline cycle on rows that keep native content: aborted/error/length
  // pure-thinking rows must not become standalone blocks (Pi's extra stop
  // lines stay mounted), yet their label line still cycles label → preview →
  // full while OSC markers survive; non-label clicks route to Pi's handler.
  // Also: a closed streaming inline row refreshes its wheel/time label on
  // render without opening.
  {
    const labelsLib = await loadLabels();
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(80);
    const T0 = 1700000000000;
    try {
      await withDateNow(T0, async (clock) => {
        labelsLib.setActiveTheme(theme);
        for (const stop of ["aborted", "error", "length"]) {
          const text = `${stop} first line\n\n${stop} second line`;
          const msg = {
            role: "assistant", timestamp: T0 - 1000, stopReason: stop, durationMs: 1000,
            content: [{ type: "thinking", thinking: text }],
          };
          const textNode = { text: "Thinking...", setText(v) { this.text = v; } };
          const labelRegion = { onMouse() { return undefined; }, child: textNode };
          const LEADING = "\x1b]133;A\x07";
          const TRAILING = "\x1b]133;B\x07";
          let captured;
          const row = {
            lastMessage: msg,
            hiddenThinkingLabel: "Thinking...",
            outputPad: 1,
            isStreaming: false,
            contentContainer: { children: [labelRegion] },
            updateContent() {},
            setHiddenThinkingLabel(label) { row.hiddenThinkingLabel = label; },
            render() {
              return [
                "",
                `${LEADING} ${row.hiddenThinkingLabel}${TRAILING}`,
                ` ${stop} native detail`,
              ];
            },
            handleMouse(event) { captured = event; return { handled: true }; },
          };
          labelsLib.captureWalkerTui({ children: [row] });
          labelsLib.setStandaloneThinking(msg, true);
          labelsLib.reconcileThinkingLabels(piS);
          const nativeLabel = row.hiddenThinkingLabel;
          const closedRaw = row.render(80);
          check(`inline ${stop}: native lines and markers stay intact`,
            closedRaw.length === 3 &&
              closedRaw[1] === `${LEADING} ${nativeLabel}${TRAILING}` &&
              closedRaw[2] === ` ${stop} native detail` &&
              !closedRaw.join("\n").includes("Collapse"),
            JSON.stringify(closedRaw.map(plainText)));
          row.handleMouse({ type: "click", button: "left", x: 0, y: 1, width: 80, height: 3 });
          const previewRaw = row.render(80);
          check(`inline ${stop}: preview keeps markers and native stop line`,
            previewRaw.length === 3 &&
              previewRaw[1].startsWith(LEADING) && previewRaw[1].endsWith(TRAILING) &&
              plainText(previewRaw[1]).includes(stop) &&
              previewRaw[2] === ` ${stop} native detail`,
            JSON.stringify(previewRaw.map(plainText)));
          row.handleMouse({ type: "click", button: "left", x: 0, y: 1, width: 80, height: 3 });
          const expandedRaw = row.render(80);
          check(`inline ${stop}: expansion keeps native stop line below`,
            expandedRaw.length > 3 &&
              plainText(expandedRaw[expandedRaw.length - 1]).includes(`${stop} native detail`) &&
              expandedRaw.join("\n").includes(text.slice(0, 12)),
            JSON.stringify(expandedRaw.map(plainText)));
          row.handleMouse({ type: "click", button: "left", x: 0, y: 1, width: 80, height: 3 });
          check(`inline ${stop}: third click returns to native label`,
            row.render(80).join("\n") === closedRaw.join("\n"), JSON.stringify(row.render(80).map(plainText)));
          captured = undefined;
          row.handleMouse({ type: "click", button: "left", x: 0, y: 2, width: 80, height: 3 });
          check(`inline ${stop}: click outside label routes to native handler`,
            captured?.y === 2, JSON.stringify(captured));
        }

        // Closed streaming inline row: label refreshes as the clock advances.
        const streamMsg = {
          role: "assistant", timestamp: T0, stopReason: null,
          content: [{ type: "text", text: "prose stays" }, { type: "thinking", thinking: "streaming inline thinking" }],
        };
        const streamTextNode = { text: "Thinking...", setText(v) { this.text = v; } };
        const streamLabelRegion = { onMouse() { return undefined; }, child: streamTextNode };
        const streamRow = {
          lastMessage: streamMsg,
          hiddenThinkingLabel: "Thinking...",
          outputPad: 1,
          isStreaming: true,
          contentContainer: { children: [streamLabelRegion] },
          updateContent() {},
          setHiddenThinkingLabel(label) { streamRow.hiddenThinkingLabel = label; },
          render() { return ["", " " + streamRow.hiddenThinkingLabel, " prose stays"]; },
          handleMouse() { return { handled: true }; },
        };
        labelsLib.captureWalkerTui({ children: [streamRow] });
        labelsLib.setStandaloneThinking(streamMsg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const firstLabel = streamRow.hiddenThinkingLabel;
        const firstLines = streamRow.render(80).map(plainText);
        clock.value += 2000;
        const secondLines = streamRow.render(80).map(plainText);
        const secondLabel = streamRow.hiddenThinkingLabel;
        check("streaming inline label refreshes while closed",
          firstLabel !== secondLabel && /0s\s*$/.test(firstLabel) && /2s\s*$/.test(secondLabel) &&
            firstLines.length === 3 && secondLines.length === 3,
          JSON.stringify({ firstLabel, secondLabel, firstLines, secondLines }));
      });
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 114. Expanded Markdown re-renders on a theme switch even when Pi's theme
  // Proxy keeps the same identity and only swaps the palette behind it.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(80);
    let palette = "\x1b[31m";
    const mutable = {
      fg: (_c, t) => `${palette}${t}\x1b[39m`,
      bg: (_c, t) => `${palette}${t}\x1b[49m`,
      bold: (t) => `\x1b[1m${t}\x1b[22m`,
      italic: (t) => `\x1b[3m${t}\x1b[23m`,
      style: (t) => t,
    };
    try {
      const msg = {
        role: "assistant", timestamp: 1700000000000, stopReason: "stop", durationMs: 1000,
        content: [{ type: "thinking", thinking: "# Heading\nbody paragraph" }],
      };
      const row = new agent.AssistantMessageComponent(undefined, true, undefined, "Thinking...", 1, []);
      row.updateContent(msg, false);
      labelsLib.setActiveTheme(mutable);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.setStandaloneThinking(msg, true);
      labelsLib.reconcileThinkingLabels(piS);
      row.handleMouse({ type: "click", button: "left", y: 1, width: 80, height: 2 });
      row.handleMouse({ type: "click", button: "left", y: 2, width: 80, height: 4 });
      const first = row.render(80).join("\n");
      check("expanded thinking uses the first palette", first.includes("\x1b[31m"),
        JSON.stringify(row.render(80).map(plainText)));
      palette = "\x1b[32m";
      const second = row.render(80).join("\n");
      check("expanded thinking invalidates on palette change",
        second.includes("\x1b[32m") && !second.includes("\x1b[31m"),
        JSON.stringify(row.render(80).map(plainText)));
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 115. Narrow standalone labels keep the marker + `N thinking` identity and
  // fit the budget instead of being middle-truncated into an unowned label.
  {
    const labelsLib = await loadLabels();
    const tui = await jiti.import("@earendil-works/pi-tui");
    const narrow = labelsLib.standaloneThinkingLabel(12, 114000, 16);
    check("narrow standalone label keeps its block identity",
      narrow.startsWith("▸12 thinking") && tui.visibleWidth(narrow) <= 16, JSON.stringify(narrow));
    const tiny = labelsLib.standaloneThinkingLabel(2, undefined, 20);
    check("settled standalone label without duration has no padding tail",
      tiny === "▸2 thinking", JSON.stringify(tiny));
  }

  // 116. Starting a new session must restore a live-hosted row's label
  // BEFORE pruning the stale detached state: pruning first left the row
  // blank (invisible) once the old transcript was gone.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piL = createMockPi();
    (mod.default ?? mod)(piL);
    const bash = piL.tools.get("bash");
    const mkCtx = (id, args) => ({
      args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true,
      isPartial: false, expanded: false, showImages: true, isError: false,
    });
    bash.renderCall({ command: "echo live" }, theme, mkCtx("lh1", { command: "echo live" }));
    const msg = {
      role: "assistant", timestamp: 1700000000000, stopReason: "pending",
      content: [
        { type: "thinking", thinking: "live host thought" },
        { type: "toolCall", id: "lh1", name: "bash", arguments: {} },
      ],
    };
    const row = {
      lastMessage: msg, hiddenThinkingLabel: "Thinking...", isStreaming: true,
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    };
    const chat = {
      children: [row],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [chat] });
    mod.detachPass(piL);
    const runId = mod.traceEntries.get("lh1")?.runId;
    check("live host fixture hides the row and stores live thinking",
      row.hiddenThinkingLabel === "" && runId !== undefined && mod.runThinkingCount(runId) === 1,
      JSON.stringify({ label: row.hiddenThinkingLabel, runId, count: runId === undefined ? -1 : mod.runThinkingCount(runId) }));
    // The rebuilt transcript no longer contains the old row; keep the row
    // reference so the label restoration itself is observable.
    chat.children = [];
    await piL.handlers.get("session_start")[0]({ reason: "new" }, {
      hasUI: true,
      ui: { setWidget() {}, setHiddenThinkingLabel() {}, requestRender() {}, notify() {} },
      sessionManager: { getEntries: () => [], getContextEntries: () => [], buildContextEntries: () => [], getBranch: () => [] },
    });
    check("session start restores a live-hosted row before pruning",
      row.hiddenThinkingLabel !== "" && /1 thinking/.test(plainText(row.hiddenThinkingLabel)),
      JSON.stringify(row.hiddenThinkingLabel));
    check("session start prunes stale live thinking state",
      mod.runThinkingForTool("lh1") === undefined && mod.hiddenRunCount() === 0 && mod.traceEntries.size === 0,
      JSON.stringify({ text: mod.runThinkingForTool("lh1"), hidden: mod.hiddenRunCount(), entries: mod.traceEntries.size }));
    piL.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
  }

  // 117. Run remap preserves detached thinking state across history re-plans:
  // splitting one run, fan-in merging runs, live row/token remaps, and
  // dropping runs the new plan no longer owns.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piL = createMockPi();
    (mod.default ?? mod)(piL);
    const bash = piL.tools.get("bash");
    const mkCtx = (id, args) => ({
      args, toolCallId: id, invalidate() {}, lastComponent: undefined,
      state: {}, cwd: "/repo", executionStarted: true, argsComplete: true,
      isPartial: false, expanded: false, showImages: true, isError: false,
    });
    const mkThinkRow = (thinking, toolId) => {
      const message = {
        role: "assistant", stopReason: "toolUse",
        content: [
          { type: "thinking", thinking },
          { type: "toolCall", id: toolId, name: "bash", arguments: {} },
        ],
      };
      const row = {
        lastMessage: message, hiddenThinkingLabel: "Thinking...",
        updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
      };
      return { message, row };
    };
    bash.renderCall({ command: "echo a" }, theme, mkCtx("a", { command: "echo a" }));
    bash.renderCall({ command: "echo b" }, theme, mkCtx("b", { command: "echo b" }));
    const oldRun = mod.traceEntries.get("a").runId;
    check("remap fixture shares one old run",
      oldRun === mod.traceEntries.get("b").runId, JSON.stringify({ a: oldRun, b: mod.traceEntries.get("b").runId }));
    const ra = mkThinkRow("think A", "a");
    const rb = mkThinkRow("think B", "b");
    const chat = {
      children: [ra.row, rb.row],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [chat] });
    mod.detachPass(piL);
    check("remap fixture stashes both thinkings on the old run",
      mod.runThinkingCount(oldRun) === 2 &&
        (mod.runThinkingForTool("a") ?? "").includes("think A") &&
        (mod.runThinkingForTool("b") ?? "").includes("think B"),
      JSON.stringify({ count: mod.runThinkingCount(oldRun), a: mod.runThinkingForTool("a"), b: mod.runThinkingForTool("b") }));
    mod.applyPlannedRuns([["a"], ["b"]]);
    const runA = mod.traceEntries.get("a").runId;
    const runB = mod.traceEntries.get("b").runId;
    check("split remap routes each thinking by its anchor",
      runA !== runB && runA !== oldRun && runB !== oldRun &&
        mod.runThinkingCount(runA) === 1 && mod.runThinkingCount(runB) === 1 &&
        (mod.runThinkingForTool("a") ?? "").includes("think A") &&
        (mod.runThinkingForTool("b") ?? "").includes("think B") &&
        mod.runThinkingCount(oldRun) === 0,
      JSON.stringify({ runA, runB, a: mod.runThinkingForTool("a"), b: mod.runThinkingForTool("b"), old: mod.runThinkingCount(oldRun) }));
    mod.applyPlannedRuns([["a", "b"]]);
    const mergedRun = mod.traceEntries.get("a").runId;
    check("fan-in remap merges both runs into one target",
      mergedRun === mod.traceEntries.get("b").runId && mergedRun !== runA && mergedRun !== runB &&
        mod.runThinkingCount(mergedRun) === 2 &&
        (mod.runThinkingForTool("a") ?? "").includes("think A") &&
        (mod.runThinkingForTool("b") ?? "").includes("think B") &&
        mod.runThinkingCount(runA) === 0 && mod.runThinkingCount(runB) === 0,
      JSON.stringify({ mergedRun, count: mod.runThinkingCount(mergedRun), a: mod.runThinkingForTool("a"), b: mod.runThinkingForTool("b") }));

    // Live hosted row: its token/item must follow a fan-in remap, and a
    // later delta must refresh the moved item instead of duplicating it.
    mod.resetTraceState();
    mod.resetDetachState();
    mod.resetLabelsState();
    bash.renderCall({ command: "echo live" }, theme, mkCtx("live", { command: "echo live" }));
    const liveRun = mod.traceEntries.get("live").runId;
    const liveMsg = {
      role: "assistant", timestamp: 1700000000000, stopReason: "pending",
      content: [
        { type: "thinking", thinking: "live token thought" },
        { type: "toolCall", id: "live", name: "bash", arguments: {} },
      ],
    };
    const liveRow = {
      lastMessage: liveMsg, hiddenThinkingLabel: "Thinking...", isStreaming: true,
      updateContent() {}, setHiddenThinkingLabel(v) { this.hiddenThinkingLabel = v; },
    };
    const liveChat = {
      children: [liveRow],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [liveChat] });
    mod.detachPass(piL);
    check("live remap fixture hosts the streaming row",
      liveRow.hiddenThinkingLabel === "" && mod.runThinkingCount(liveRun) === 1,
      JSON.stringify({ label: liveRow.hiddenThinkingLabel, liveRun, count: mod.runThinkingCount(liveRun) }));
    await piL.handlers.get("message_start")[0]({ message: { role: "user", content: [{ type: "text", text: "break" }] } }, {});
    bash.renderCall({ command: "echo live2" }, theme, mkCtx("live2", { command: "echo live2" }));
    const live2Run = mod.traceEntries.get("live2").runId;
    const rc = mkThinkRow("stashed C", "live2");
    const chat2 = {
      children: [liveRow, rc.row],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [chat2] });
    mod.detachPass(piL);
    check("second run holds its own thinking",
      live2Run !== liveRun && mod.runThinkingCount(live2Run) === 1,
      JSON.stringify({ liveRun, live2Run, count: mod.runThinkingCount(live2Run) }));
    mod.applyPlannedRuns([["live", "live2"]]);
    const liveMerged = mod.traceEntries.get("live").runId;
    check("live fan-in moves the token and stashed thinking",
      liveMerged === mod.traceEntries.get("live2").runId &&
        mod.runThinkingCount(liveMerged) === 2 &&
        (mod.runThinkingForTool("live") ?? "").includes("live token thought") &&
        (mod.runThinkingForTool("live2") ?? "").includes("stashed C"),
      JSON.stringify({ liveMerged, count: mod.runThinkingCount(liveMerged), live: mod.runThinkingForTool("live"), c: mod.runThinkingForTool("live2") }));
    liveMsg.content[0].thinking = "live token updated";
    const liveChat2 = {
      children: [liveRow],
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    };
    mod.captureWalkerTui({ children: [liveChat2] });
    mod.detachPass(piL);
    check("live delta after remap refreshes in place, no duplicate",
      mod.runThinkingCount(liveMerged) === 2 &&
        (mod.runThinkingForTool("live") ?? "").includes("live token updated") &&
        liveRow.hiddenThinkingLabel === "",
      JSON.stringify({ count: mod.runThinkingCount(liveMerged), live: mod.runThinkingForTool("live"), label: liveRow.hiddenThinkingLabel }));
    mod.resetTraceState();
    mod.applyPlannedRuns([]);
    check("dropped remap targets release stashed thinking state",
      mod.runThinkingCount(liveMerged) === 0 && mod.runThinkingForTool("live") === undefined && mod.hiddenRunCount() === 0,
      JSON.stringify({ count: mod.runThinkingCount(liveMerged), live: mod.runThinkingForTool("live"), hidden: mod.hiddenRunCount() }));
    piL.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
  }

  // 118. Wrap unwrapping guards: a foreign render shadow is never touched,
  // and a failed handleMouse restore rolls back the render restore (so clicks
  // cannot re-base against a stock layout). Shutdown cancels a scheduled pass.
  {
    const wrapLib = await jiti.import(path.join(HERE, "wrap.ts"));
    wrapLib.resetWrapState();
    const piW2 = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const baseNode = (id) => ({
      toolCallId: id,
      getRenderShell: () => "self",
      render() { return ["", "› row"]; },
      handleMouse(e) { return `hit:${e?.y}`; },
    });
    const node = baseNode("w-foreign");
    const origRender = node.render;
    const origHandle = node.handleMouse;
    wrapLib.wrapToolComponent(node, piW2);
    const shadowHandle = node.handleMouse;
    const foreignRender = () => ["foreign"];
    node.render = foreignRender;
    check("unwrap leaves a foreign render shadow intact",
      wrapLib.unwrapToolComponent(node) === true && node.render === foreignRender,
      JSON.stringify({ same: node.render === foreignRender }));
    check("foreign-render unwrap still restores handleMouse",
      node.handleMouse === origHandle && shadowHandle !== origHandle,
      JSON.stringify({ restored: node.handleMouse === origHandle }));
    check("second unwrap is a no-op after the marker is cleared",
      wrapLib.unwrapToolComponent(node) === false, "unexpected second unwrap");
    const rollback = baseNode("w-rollback");
    const origRollbackRender = rollback.render;
    const origRollbackHandle = rollback.handleMouse;
    wrapLib.wrapToolComponent(rollback, piW2);
    const shadowRender = rollback.render;
    const lockedHandle = rollback.handleMouse;
    Object.defineProperty(rollback, "handleMouse", {
      configurable: true,
      get() { return lockedHandle; },
      set() { throw new Error("locked"); },
    });
    check("failed handleMouse restore rolls back render shadow",
      wrapLib.unwrapToolComponent(rollback) === false &&
        rollback.render === shadowRender && rollback.handleMouse === lockedHandle,
      JSON.stringify({ renderShadow: rollback.render === shadowRender, handle: rollback.handleMouse === lockedHandle }));
    Object.defineProperty(rollback, "handleMouse", {
      configurable: true, writable: true, value: lockedHandle,
    });
    check("rollback unwrap succeeds once handleMouse is writable",
      wrapLib.unwrapToolComponent(rollback) === true &&
        rollback.handleMouse === origRollbackHandle && rollback.render === origRollbackRender,
      JSON.stringify({ handle: rollback.handleMouse === origRollbackHandle, render: rollback.render === origRollbackRender }));

    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piC = createMockPi();
    (mod.default ?? mod)(piC);
    const read = piC.tools.get("read");
    const { ctx } = callContext({ args: { path: "/a" }, toolCallId: "sched-stop" });
    read.renderCall(ctx.args, theme, ctx);
    const prevTool = {
      toolCallId: "sched-prev", getRenderShell: () => "self",
      render() { return ["› prev"]; }, handleMouse() {},
    };
    const fake = {
      toolCallId: "sched-stop", getRenderShell: () => "self",
      render() { return ["", "› read /a"]; }, handleMouse() {},
    };
    mod.captureWalkerTui({ children: [prevTool, fake] });
    const before = mod.wrapStatus();
    mod.scheduleWrappingPass(piC);
    piC.handlers.get("session_shutdown")[0]({ reason: "quit" });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    check("shutdown cancels a scheduled wrapping pass",
      mod.wrapStatus() === before && fake.render(100)[0] === "",
      JSON.stringify({ before, after: mod.wrapStatus(), line: fake.render(100)[0] }));
  }

  // 119. A managed preview label that happens to start with standalone
  // block grammar must not be treated as standalone ownership.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(80);
    try {
      const thinking = "▸1 thinking impostor preview " + "body ".repeat(40);
      const msg = {
        role: "assistant", timestamp: 1700000000000 - 2000, stopReason: "stop", durationMs: 2000,
        content: [{ type: "thinking", thinking }],
      };
      const row = new agent.AssistantMessageComponent(
        undefined, true, undefined, "Thinking...", 1, [],
      );
      row.updateContent(msg, false);
      labelsLib.setActiveTheme(theme);
      labelsLib.captureWalkerTui({ children: [row] });
      labelsLib.reconcileThinkingLabels(piS);
      const label = plainText(row.hiddenThinkingLabel).trim();
      check("managed preview label matches standalone grammar",
        /^▸1 thinking\b/.test(label), JSON.stringify(label));
      const lines = row.render(80).map(plainText);
      check("managed preview matching block grammar keeps its rail row",
        lines.some((line) => line.trimStart().startsWith("▏") && line.includes("▸1 thinking")) &&
          !lines.some((line) => /^\s*▸1 thinking\b/.test(line)),
        JSON.stringify(lines));
      row.handleMouse({ type: "click", button: "left", x: 0, y: 1, width: 80, height: lines.length });
      const after = row.render(80).map(plainText);
      check("managed preview click does not become a standalone block",
        !after.some((line) => line.includes("▴Collapse")), JSON.stringify(after));
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 120. Compaction rebuild must not let stale pre-compaction components
  // resurrect a pruned tool id into the live run. The stale id becomes the
  // run owner while its component is gone from the chat; the real
  // post-compaction tool joins as non-owner and renders nothing below the
  // compaction summary.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const piL = createMockPi();
    (mod.default ?? mod)(piL);
    const bash = piL.tools.get("bash");
    const mkCtx = (id, args, state, invalidate) => ({
      args, toolCallId: id, invalidate: invalidate ?? (() => {}), lastComponent: undefined,
      state, cwd: "/repo", executionStarted: true, argsComplete: true,
      isPartial: false, expanded: false, showImages: true, isError: false,
    });
    await piL.handlers.get("session_start")[0]({}, {
      hasUI: true,
      ui: { setWidget() {}, setHiddenThinkingLabel() {}, requestRender() {}, notify() {} },
      sessionManager: { getEntries: () => [], getContextEntries: () => [], buildContextEntries: () => [], getBranch: () => [] },
    });
    const stale = [];
    let staleInval = 0;
    for (const id of ["c0", "c1", "c2", "c3"]) {
      const state = {};
      const ctx = mkCtx(id, { command: "echo " + id }, state);
      if (id === "c0") {
        ctx.invalidate = () => {
          staleInval++;
          bash.renderCall(ctx.args, theme, ctx);
        };
      }
      stale.push({ ctx, state });
      bash.renderCall(ctx.args, theme, ctx);
    }
    await new Promise((resolve) => setImmediate(resolve));
    const baselineInval = staleInval;
    check("compaction fixture shares one pre-compaction run",
      mod.traceEntries.get("c0").runId === mod.traceEntries.get("c3").runId,
      JSON.stringify([...mod.traceEntries.values()].map((entry) => entry.runId)));
    const keptMessages = ["c1", "c2", "c3"].map((id, i) => ({
      type: "message", id: "keep-" + i,
      message: {
        role: "assistant", timestamp: 1700000000000 - 1000 + i, stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "kept thinking " + id },
          { type: "toolCall", id, name: "bash", arguments: { command: "echo " + id } },
        ],
      },
    }));
    const entries = [
      { type: "compaction", id: "comp1", summary: "COMPACT SUMMARY", tokensBefore: 252705, firstKeptEntryId: "keep-0", timestamp: 1700000000000 },
      ...keptMessages,
    ];
    const sm = { getEntries: () => entries, getBranch: () => entries, buildContextEntries: () => entries };
    await piL.handlers.get("session_compact")[0]({}, { sessionManager: sm });
    // Pi's compaction_end clears the chat and mounts the kept rows + summary;
    // the old components are no longer in the tree.
    mod.captureWalkerTui({ children: [{ children: [], removeChild() {} }] });
    mod.collapseTick(piL);
    check("compaction does not resurrect the pruned owner",
      !mod.traceEntries.has("c0") && staleInval === baselineInval,
      JSON.stringify({ hasC0: mod.traceEntries.has("c0"), staleInval, baselineInval, entries: [...mod.traceEntries.keys()] }));
    await piL.handlers.get("message_start")[0]({ message: { role: "assistant", content: [] } }, {});
    const liveState = {};
    const liveCtx = mkCtx("live-after-compact", { command: "echo live" }, liveState);
    const liveComp = bash.renderCall(liveCtx.args, theme, liveCtx);
    const liveLines = liveComp.render(100).map(plainText);
    const liveRun = mod.traceEntries.get("live-after-compact")?.runId;
    check("live block below compaction is its own run owner",
      liveRun !== undefined && mod.traceEntries.get("c1")?.runId !== liveRun &&
        liveLines.length === 1 && /^▸1 bash\b/.test(liveLines[0]),
      JSON.stringify({ liveRun, keptRun: mod.traceEntries.get("c1")?.runId, liveLines, entries: [...mod.traceEntries.keys()] }));
    const beforeStale = staleInval;
    stale[0].ctx.invalidate();
    check("stale invalidate after rebuild cannot reclaim a pruned id",
      !mod.traceEntries.has("c0") && staleInval > beforeStale &&
        mod.traceEntries.get("live-after-compact")?.runId === liveRun,
      JSON.stringify({ hasC0: mod.traceEntries.has("c0"), staleInval, beforeStale, liveRun: mod.traceEntries.get("live-after-compact")?.runId }));
    piL.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
  }

  // 121. Streaming updates deliver fresh message copies with the same
  // timestamp. An open standalone block must stay open across those copies
  // (and the final copy); only a genuinely new message object on a reused
  // row starts collapsed.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(100);
    const now = 1700000000000;
    try {
      await withDateNow(now, async () => {
        const first = {
          role: "assistant", timestamp: now - 3000, stopReason: "pending",
          content: [{ type: "thinking", thinking: "singleton stream body ".repeat(20) }],
        };
        const row = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        row.updateContent(first, true);
        labelsLib.setActiveTheme(theme);
        labelsLib.captureWalkerTui({ children: [row] });
        labelsLib.setStandaloneThinking(first, true);
        labelsLib.reconcileThinkingLabels(piS);
        const closed = row.render(100).map(plainText);
        row.handleMouse({ type: "click", button: "left", y: 1, width: 100, height: closed.length });
        const opened = row.render(100).map(plainText);
        check("streaming standalone opens with a block",
          opened.length === 4 && opened[1].startsWith("▾1 thinking") &&
            opened[3].startsWith("▴Collapse"),
          JSON.stringify(opened));

        const second = {
          ...first,
          content: [{ type: "thinking", thinking: "singleton stream body ".repeat(20) + "more" }],
        };
        row.updateContent(second, true);
        labelsLib.setStandaloneThinking(second, true);
        labelsLib.reconcileThinkingLabels(piS);
        const afterDelta = row.render(100).map(plainText);
        check("streaming delta copy keeps the standalone block open",
          afterDelta.length === 4 && afterDelta[1].startsWith("▾1 thinking") &&
            afterDelta[3].startsWith("▴Collapse"),
          JSON.stringify(afterDelta));

        const final = { ...second, stopReason: "stop", durationMs: 3000 };
        row.updateContent(final, false);
        labelsLib.reconcileThinkingLabels(piS);
        const afterFinal = row.render(100).map(plainText);
        check("final message copy keeps the standalone block open",
          afterFinal.length === 4 && afterFinal[1].startsWith("▾1 thinking") &&
            afterFinal[3].startsWith("▴Collapse"),
          JSON.stringify(afterFinal));

        const nextMsg = {
          role: "assistant", timestamp: now + 5000, stopReason: "stop", durationMs: 1000,
          content: [{ type: "thinking", thinking: "brand new message body ".repeat(20) }],
        };
        row.updateContent(nextMsg, false);
        labelsLib.setStandaloneThinking(nextMsg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const reused = row.render(100).map(plainText);
        check("reused row for a new message starts collapsed",
          reused.length === 2 && reused[1].startsWith("▸1 thinking"),
          JSON.stringify(reused));
      });
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 122. A thinking-then-prose row renders the same block depth through the
  // real TUI Container dispatch, stops its wheel as soon as prose starts,
  // and keeps an opened block open across Pi's streaming message copies.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const tui = await jiti.import("@earendil-works/pi-tui");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(100);
    const now = 1700000000000;
    try {
      await withDateNow(now, async () => {
        const thinking = "mixed dispatch body ".repeat(40);
        const msg = {
          role: "assistant", timestamp: now - 3000, stopReason: null,
          content: [
            { type: "thinking", thinking },
            { type: "text", text: "ANSWER BODY VISIBLE" },
          ],
        };
        const row = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        row.updateContent(msg, true);
        labelsLib.setActiveTheme(theme);
        labelsLib.captureWalkerTui({ children: [row] });
        labelsLib.setStandaloneThinking(msg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const closed = row.render(100).map(plainText);
        check("mixed prose row starts as a settled block, not a spinner",
          closed.some((l) => l.startsWith("▸1 thinking")) &&
            !closed.some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(l)) &&
            closed.some((l) => l.includes("ANSWER BODY VISIBLE")),
          JSON.stringify(closed));

        const container = new tui.Container();
        container.addChild(row);
        container.render(100);
        const handled = container.handleMouse({
          type: "click", button: "left", x: 2, y: 1, width: 100, height: 60,
        });
        const opened = row.render(100).map(plainText);
        const header = opened.findIndex((l) => l.startsWith("▾1 thinking"));
        const preview = opened.findIndex((l) => l.includes("\u258f"));
        const footer = opened.findIndex((l) => l.startsWith("▴Collapse"));
        const prose = opened.findIndex((l) => l.includes("ANSWER BODY VISIBLE"));
        check("real Container dispatch opens the mixed block above its prose",
          handled?.handled === true && header >= 0 && preview > header &&
            footer > preview && prose > footer,
          JSON.stringify({ handled, opened }));

        const delta = {
          ...msg,
          content: [
            { type: "thinking", thinking: thinking + " more" },
            { type: "text", text: "ANSWER BODY VISIBLE plus streamed words" },
          ],
        };
        row.updateContent(delta, true);
        labelsLib.setStandaloneThinking(delta, true);
        labelsLib.reconcileThinkingLabels(piS);
        const afterDelta = row.render(100).map(plainText);
        check("streaming copy keeps the mixed block open with new prose",
          afterDelta.some((l) => l.startsWith("▾1 thinking")) &&
            afterDelta.some((l) => l.startsWith("▴Collapse")) &&
            afterDelta.some((l) => l.includes("plus streamed words")),
          JSON.stringify(afterDelta));

        const deltaFooter = afterDelta.findIndex((l) => l.startsWith("▴Collapse"));
        container.render(100);
        container.handleMouse({
          type: "click", button: "left", x: 2, y: deltaFooter, width: 100, height: 60,
        });
        const reclosed = row.render(100).map(plainText);
        check("closing the mixed block restores its header and prose",
          reclosed.some((l) => l.startsWith("▸1 thinking")) &&
            !reclosed.some((l) => l.startsWith("▴Collapse") || l.includes("\u258f")) &&
            reclosed.some((l) => l.includes("plus streamed words")),
          JSON.stringify(reclosed));
      });
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 123. An older activation's shutdown must not cancel the wrapping pass
  // scheduled by a newer activation sharing the module instance.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piA = createMockPi();
    factory(piA);
    const piB = createMockPi();
    factory(piB);
    try {
      const before = mod.wrapStatus();
      mod.scheduleWrappingPass(piB);
      piA.handlers.get("session_shutdown")?.[0]?.({ reason: "fork" });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      check("older shutdown leaves the newer scheduled pass alive",
        mod.wrapStatus() !== before,
        JSON.stringify({ before, after: mod.wrapStatus() }));
      const notes = [];
      await piB.commands.get("collapse").handler("", { ui: { notify: (m) => notes.push(m) } });
      check("older shutdown does not arm shared history phase",
        !notes.join("").includes("shutdown:fork"), notes.join("").slice(-200));
    } finally {
      piB.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
    }
  }

  // 124. A completed stopReason "length" row is settled: no spinner and no
  // message age displayed as thinking time, with or without durationMs.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(100);
    const now = 1700000000000;
    try {
      await withDateNow(now, async () => {
        const msg = {
          role: "assistant", timestamp: now - 2700000, stopReason: "length",
          content: [
            { type: "thinking", thinking: "truncated thinking body" },
            { type: "text", text: "PARTIAL ANSWER VISIBLE" },
          ],
        };
        const row = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        row.updateContent(msg, false);
        labelsLib.setActiveTheme(theme);
        labelsLib.captureWalkerTui({ children: [row] });
        labelsLib.setStandaloneThinking(msg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const closed = row.render(100).map(plainText);
        check("length stop row is settled and timeless",
          closed.some((l) => l.includes("▸1 thinking")) &&
            !closed.some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(l)) &&
            !closed.some((l) => l.includes("45m")) &&
            closed.some((l) => l.includes("PARTIAL ANSWER VISIBLE")),
          JSON.stringify(closed));
        const labelY = closed.findIndex((l) => l.includes("▸1 thinking"));
        row.handleMouse({
          type: "click", button: "left", x: 2, y: labelY, width: 100, height: 40,
        });
        const opened = row.render(100).map(plainText);
        check("length stop preview agrees on settled rail",
          opened.some((l) => l.includes("\u258f")) &&
            !opened.some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(l)) &&
            opened.some((l) => l.includes("PARTIAL ANSWER VISIBLE")),
          JSON.stringify(opened));

        const quietMsg = {
          role: "assistant", timestamp: now - 2700000, stopReason: "length",
          content: [{ type: "thinking", thinking: "length-only thinking body" }],
        };
        const quietRow = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        quietRow.updateContent(quietMsg, false);
        labelsLib.captureWalkerTui({ children: [quietRow] });
        labelsLib.setStandaloneThinking(quietMsg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const quietLines = quietRow.render(100).map(plainText);
        check("length stop pure-thinking row is settled and timeless",
          quietLines.some((l) => l.includes("▸1 thinking")) &&
            !quietLines.some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(l)) &&
            !quietLines.some((l) => l.includes("45m")),
          JSON.stringify(quietLines));

        const timed = {
          ...msg,
          durationMs: 45000,
          content: [
            { type: "thinking", thinking: "timed truncated thinking" },
            { type: "text", text: "PARTIAL ANSWER VISIBLE" },
          ],
        };
        const timedRow = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        timedRow.updateContent(timed, false);
        labelsLib.captureWalkerTui({ children: [timedRow] });
        labelsLib.setStandaloneThinking(timed, true);
        labelsLib.reconcileThinkingLabels(piS);
        const timedLines = timedRow.render(100).map(plainText);
        check("length stop row shows stated duration without spinning",
          timedLines.some((l) => l.includes("▸1 thinking") && l.includes("45s")) &&
            !timedLines.some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(l)),
          JSON.stringify(timedLines));
      });
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 125. A mixed row with two hidden thinking runs (thinking -> toolCall ->
  // thinking -> prose) renders one block in place of BOTH labels, and routes
  // clicks below the block to Pi's native coordinates.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(100);
    const now = 1700000000000;
    try {
      await withDateNow(now, async () => {
        const msg = {
          role: "assistant", timestamp: now - 3000, stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "FIRST RUN BODY" },
            { type: "toolCall", id: "multi-mixed-1", name: "bash", arguments: { command: "echo hi" } },
            { type: "thinking", thinking: "SECOND RUN BODY" },
            { type: "text", text: "MIXED PROSE VISIBLE" },
          ],
        };
        const row = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        row.updateContent(msg, false);
        const nativeHits = [];
        const nativeHandle = row.handleMouse.bind(row);
        row.handleMouse = (event) => {
          nativeHits.push(event?.y);
          return nativeHandle(event);
        };
        labelsLib.setActiveTheme(theme);
        labelsLib.captureWalkerTui({ children: [row] });
        labelsLib.setStandaloneThinking(msg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const closed = row.render(100).map(plainText);
        const closedLabelCount = closed.filter((l) => /^\s*▸?\d+ thinking/.test(l)).length;
        const closedHeader = closed.findIndex((l) => l.startsWith("▸2 thinking"));
        const closedProse = closed.findIndex((l) => l.includes("MIXED PROSE VISIBLE"));
        const closedBlankRun = closed.some((l, i) => i > 0 && i < closed.length - 1 &&
          l.trim() === "" && closed[i - 1].trim() === "" && i > closedHeader && i < closedProse);
        check("multi-run mixed row replaces both labels with one block",
          closedLabelCount === 1 && closedHeader >= 0 && closedProse > closedHeader &&
            closed.filter((l) => l.trim() === "").length <= 2,
          JSON.stringify(closed));
        check("mixed multi-run block has no extra blank gap before prose",
          !closedBlankRun, JSON.stringify(closed));

        nativeHits.length = 0;
        row.handleMouse({
          type: "click", button: "left", x: 2, y: closedProse, width: 100, height: 40,
        });
        // Native prose y for this content is 5; the block splices three lines
        // into one, so the displayed y is 2 less.
        check("mixed closed click reaches native prose coordinate",
          nativeHits.includes(5), JSON.stringify({ nativeHits, closed }));

        nativeHits.length = 0;
        row.handleMouse({
          type: "click", button: "left", x: 2, y: closedHeader, width: 100, height: 40,
        });
        const opened = row.render(100).map(plainText);
        const openHeader = opened.findIndex((l) => l.startsWith("▾2 thinking"));
        const openFooter = opened.findIndex((l) => l.startsWith("▴Collapse"));
        const openProse = opened.findIndex((l) => l.includes("MIXED PROSE VISIBLE"));
        check("multi-run mixed block opens once above prose",
          openHeader >= 0 && openFooter > openHeader && openProse > openFooter &&
            opened.filter((l) => l.includes("FIRST RUN BODY") || l.includes("SECOND RUN BODY")).length === 1,
          JSON.stringify(opened));
        nativeHits.length = 0;
        row.handleMouse({
          type: "click", button: "left", x: 2, y: openProse, width: 100, height: 40,
        });
        check("mixed open click below block reaches native prose coordinate",
          nativeHits.includes(5), JSON.stringify({ nativeHits, opened }));
      });
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 126. Inline multi-run rows (prose before thinking): clicking either label
  // opens one preview replacing BOTH labels; expanded clicks translate the
  // lines below the spliced preview back to native coordinates.
  {
    const labelsLib = await loadLabels();
    const agent = await jiti.import("@earendil-works/pi-coding-agent");
    const piS = { getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }) };
    const columns = preserveColumns();
    columns.set(100);
    const now = 1700000000000;
    try {
      await withDateNow(now, async () => {
        const msg = {
          role: "assistant", timestamp: now - 3000, stopReason: "toolUse",
          content: [
            { type: "text", text: "LEADING PROSE VISIBLE" },
            { type: "thinking", thinking: "FIRST INLINE BODY" },
            { type: "toolCall", id: "multi-inline-1", name: "bash", arguments: { command: "echo hi" } },
            { type: "thinking", thinking: "SECOND INLINE BODY" },
            { type: "text", text: "TRAILING PROSE VISIBLE" },
          ],
        };
        const row = new agent.AssistantMessageComponent(
          undefined, true, undefined, "Thinking...", 1, [],
        );
        row.updateContent(msg, false);
        const nativeHits = [];
        const nativeHandle = row.handleMouse.bind(row);
        row.handleMouse = (event) => {
          nativeHits.push(event?.y);
          return nativeHandle(event);
        };
        labelsLib.setActiveTheme(theme);
        labelsLib.captureWalkerTui({ children: [row] });
        labelsLib.setStandaloneThinking(msg, true);
        labelsLib.reconcileThinkingLabels(piS);
        const closed = row.render(100).map(plainText);
        const labels = closed
          .map((l, i) => (/^\s*▸2 thinking/.test(l) ? i : -1))
          .filter((i) => i >= 0);
        const trailingY = closed.findIndex((l) => l.includes("TRAILING PROSE VISIBLE"));
        check("inline multi-run row keeps both native label lines",
          labels.length === 2 && trailingY > labels[1],
          JSON.stringify({ closed, labels, trailingY }));

        row.handleMouse({
          type: "click", button: "left", x: 2, y: labels[1], width: 100, height: 40,
        });
        const opened = row.render(100).map(plainText);
        const preview = opened.findIndex((l) => l.includes("\u258f"));
        const openedLabels = opened.filter((l) => /^\s*[▸▾▴]?\d+ thinking/.test(l)).length;
        const openedTrailing = opened.findIndex((l) => l.includes("TRAILING PROSE VISIBLE"));
        check("clicking second inline label opens one preview for both runs",
          preview >= 0 && openedLabels === 0 &&
            !opened.some((l) => l.includes("SECOND INLINE BODY") && l.includes("thinking")) &&
            openedTrailing > preview,
          JSON.stringify(opened));

        row.handleMouse({
          type: "click", button: "left", x: 2, y: preview, width: 100, height: 40,
        });
        const expanded = row.render(100).map(plainText);
        const expandedTrailing = expanded.findIndex((l) => l.includes("TRAILING PROSE VISIBLE"));
        check("expanded inline multi-run row keeps trailing prose",
          expanded.some((l) => l.includes("FIRST INLINE BODY")) &&
            expanded.some((l) => l.includes("SECOND INLINE BODY")) &&
            expandedTrailing > preview,
          JSON.stringify(expanded));
        nativeHits.length = 0;
        row.handleMouse({
          type: "click", button: "left", x: 2, y: expandedTrailing, width: 100, height: 40,
        });
        // Native trailing prose is at y 6; expansion added lines above it.
        check("expanded inline click below preview reaches native trailing prose",
          nativeHits.includes(6), JSON.stringify({ nativeHits, expanded, expandedTrailing }));
      });
    } finally {
      labelsLib.setActiveTheme(undefined);
      columns.restore();
    }
  }

  // 127. Visible and click-opened stock boxes follow outputPad=0: the box
  // must lose its 1-cell left pad just like Pi's own contentBox.
  {
    const read = pi.tools.get("read");
    const args = { path: "/path/to/file" };
    const savedPad = pi._pad;
    const savedHidden = pi._hidden;
    try {
      pi._hidden = false;
      pi._pad = 0;
      resetTrace();
      const { ctx } = callContext({ args, outputPad: 0 });
      const lines = read.renderCall(args, ansiTheme, ctx).render(40).map(plainText);
      const visibleContent = lines.find((line) => line.includes("/path/to/file"));
      check("visible stock box honors context outputPad 0",
        !!visibleContent && !visibleContent.startsWith(" "), JSON.stringify(lines));

      pi._hidden = true;
      pi._pad = 0;
      resetTrace();
      const state = {};
      const { ctx: octx } = callContext({
        args, state, outputPad: 0, expanded: true, isPartial: false,
      });
      read.renderCall(args, ansiTheme, octx);
      read.renderResult(textResult(5300), { expanded: true, isPartial: false }, ansiTheme, octx);
      openRun(read.renderCall(args, ansiTheme, octx));
      clickFirstRow(read.renderCall(args, ansiTheme, octx));
      const opened = read.renderCall(args, ansiTheme, octx).render(40).map(plainText);
      const content = opened.find((line) => line.includes("/path/to/file"));
      check("opened stock box honors context outputPad 0",
        !!content && !content.startsWith(" "), JSON.stringify(opened));
    } finally {
      pi._pad = savedPad;
      pi._hidden = savedHidden;
      resetTrace();
    }
  }

  // 128. A transient stock-renderer failure must not commit the paint gate:
  // the next render retries and shows the row instead of freezing the old
  // frame forever.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tui = await jiti.import("@earendil-works/pi-tui");
    let calls = 0;
    const wrapped = mod.collapseDefinition({
      name: "flaky_paint_tool",
      description: "",
      parameters: {},
      async execute() {},
      renderCall() {
        calls++;
        if (calls === 1) throw new Error("renderer boom");
        return new tui.Text("FLAKY BODY VISIBLE", 0, 0);
      },
      renderResult() {
        return new tui.Text("", 0, 0);
      },
    }, pi);
    try {
      const { ctx } = callContext({ args: {}, toolCallId: "flaky-paint-1" });
      const comp = wrapped.renderCall({}, theme, ctx);
      openRun(comp);
      clickFirstRow(comp); // first paint attempt throws inside the stock renderer
      const retry = comp.render(100).map(plainText).join("\n");
      check("failed paint retries on the next render",
        calls >= 2 && retry.includes("FLAKY BODY VISIBLE"),
        JSON.stringify({ calls, retry }));
    } finally {
      resetTrace();
    }
  }

  // 129. pruneTrace must not drop a recovered timing window for a kept
  // branch tool that has not mounted yet.
  {
    const traceLib = await loadTrace("js");
    traceLib.resetTraceState();
    const T0 = 1700000000000;
    traceLib.noteHistoryTimings(new Map([["future-untraced", { startedAt: T0, endedAt: T0 + 1000 }]]));
    traceLib.pruneTrace(new Set(["future-untraced"]));
    check("prune keeps history timing for an unmounted kept tool",
      traceLib.timingStatus().includes("history=1 windows"), traceLib.timingStatus());
    traceLib.pruneTrace(new Set());
    check("prune drops history timing outside keepIds",
      traceLib.timingStatus().includes("history=0 windows"), traceLib.timingStatus());
  }

  // 130. A newer activation starts with fresh breathing/diagnostic state
  // instead of inheriting counters from the module's previous activation.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piA = createMockPi();
    factory(piA);
    let piB;
    try {
      const bash = piA.tools.get("bash");
      const args = { command: "sleep 1" };
      const ctx = {
        args, toolCallId: "activation-breathe", invalidate: () => {}, lastComponent: undefined,
        state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: true,
        expanded: false, showImages: true, isError: false,
      };
      bash.renderCall(args, theme, ctx);
      mod.breatheTick(piA);
      const notesA = [];
      await piA.commands.get("collapse").handler("", { ui: { notify: (m) => notesA.push(m) } });
      check("first activation breathe tick counted",
        notesA.join("").includes("ticks=1"), notesA.join("").slice(-200));
      piB = createMockPi();
      factory(piB);
      mod.breatheTick(piB);
      const notesB = [];
      await piB.commands.get("collapse").handler("", { ui: { notify: (m) => notesB.push(m) } });
      check("new activation starts from zero breathe ticks",
        notesB.join("").includes("ticks=1"), notesB.join("").slice(-200));
    } finally {
      piB?.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
    }
  }

  // 131. A throwing getSettings must fail open to visible thinking rather
  // than aborting the whole poll tick before visibility-toggle pokes run.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piS = createMockPi();
    factory(piS);
    try {
      await piS.handlers.get("session_start")[0]?.({}, {
        hasUI: true, ui: { setWidget() {}, setHiddenThinkingLabel() {} },
        sessionManager: { getEntries: () => [] },
      });
      const bash = piS.tools.get("bash");
      const args = { command: "sleep 1" };
      let invalidated = 0;
      const ctx = {
        args, toolCallId: "settings-fail", invalidate: () => { invalidated++; },
        lastComponent: undefined, state: {}, cwd: "/repo", executionStarted: true,
        argsComplete: true, isPartial: false, expanded: false, showImages: true, isError: false,
      };
      bash.renderCall(args, theme, ctx);
      mod.collapseTick(piS);
      piS.getSettings = () => { throw new Error("settings unavailable"); };
      mod.collapseTick(piS);
      const notes = [];
      await piS.commands.get("collapse").handler("", { ui: { notify: (m) => notes.push(m) } });
      check("throwing getSettings tick still pokes known tools",
        invalidated > 0, JSON.stringify({ invalidated, notes: notes.join("").slice(-200) }));
      check("throwing getSettings reports stock mode",
        notes.join("").includes("stock sections"), notes.join("").slice(-200));
    } finally {
      piS.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
    }
  }

  // 132. Settings/style helpers fail open on throwing accessors and partial
  // themes instead of aborting a render or losing available styling.
  {
    const columns = preserveColumns();
    const settingsMod = await jiti.import(path.join(HERE, "settings.ts"));
    try {
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        get() { throw new Error("columns unavailable"); },
      });
      check("throwing columns accessor fails open",
        settingsMod.currentColumns() === undefined, String(settingsMod.currentColumns()));
    } finally {
      columns.restore();
    }
    const lineMod = await jiti.import(path.join(HERE, "line.ts"));
    const italicOnly = { italic: (text) => `<i>${text}</i>` };
    check("quietText still italicizes when fg is missing",
      lineMod.quietText(italicOnly, "note") === "<i>note</i>",
      lineMod.quietText(italicOnly, "note"));
    const throwingFg = {
      fg: () => { throw new Error("fg down"); },
      italic: (text) => `<i>${text}</i>`,
    };
    check("quietText italicizes when fg throws",
      lineMod.quietText(throwingFg, "note") === "<i>note</i>",
      lineMod.quietText(throwingFg, "note"));
    check("dimText degrades to plain text when fg throws",
      lineMod.dimText(throwingFg, "note") === "note",
      lineMod.dimText(throwingFg, "note"));
    check("quietText prefers fg when present",
      lineMod.quietText(theme, "note") === "<i><thinkingText>note</></i>",
      lineMod.quietText(theme, "note"));
  }

  // 133. Non-owner trace members render nothing, so their per-frame sync and
  // cached renderCall must not sample the theme (fingerprint) at all.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piE = createMockPi();
    factory(piE);
    // Start in live phase so the two tools share one run (one owner + one
    // empty non-owner member).
    mod.resetTraceState();
    mod.resetLabelsState?.();
    try {
      let themeCalls = 0;
      const spyTheme = {
        ...theme,
        fg: (color, text) => { themeCalls++; return theme.fg(color, text); },
        bg: (color, text) => { themeCalls++; return theme.bg(color, text); },
        style: (text, opts) => { themeCalls++; return theme.style(text, opts); },
        bold: (text) => { themeCalls++; return theme.bold(text); },
        italic: (text) => { themeCalls++; return theme.italic(text); },
      };
      const read = piE.tools.get("read");
      const bash = piE.tools.get("bash");
      const mkCtx = (toolCallId, args, state) => ({
        args, toolCallId, invalidate: () => {}, lastComponent: undefined, state,
        cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false,
      });
      const readArgs = { path: "/tmp/owner.txt" };
      const readCtx = mkCtx("eff-owner", readArgs, {});
      const owner = read.renderCall(readArgs, spyTheme, readCtx);
      owner.render(80);
      const bashArgs = { command: "echo member" };
      const bashCtx = mkCtx("eff-member", bashArgs, {});
      themeCalls = 0;
      const member = bash.renderCall(bashArgs, spyTheme, bashCtx);
      check("non-owner renderCall does not sample theme",
        themeCalls === 0, String(themeCalls));
      themeCalls = 0;
      member.render(80);
      check("non-owner render does not sample theme",
        themeCalls === 0, String(themeCalls));
      themeCalls = 0;
      bash.renderCall(bashArgs, spyTheme, bashCtx);
      check("cached non-owner renderCall does not sample theme",
        themeCalls === 0, String(themeCalls));
    } finally {
      piE.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
    }
  }

  // 134. Idle breathe ticks must not rescan every trace entry; a real state
  // change (a new live tool) invalidates the cached liveness set.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piB = createMockPi();
    factory(piB);
    try {
      mod.resetTraceState();
      mod.resetLabelsState?.();
      let entryReads = 0;
      const raw = {
        id: "idle-entry", runId: 1, toolName: "bash", original: {}, args: {},
        rowOpen: false, expanded: false, isError: false, isPartial: false,
        executionStarted: true, argsComplete: true, hasResult: true,
        turnSeq: 0, history: true,
      };
      const proxy = new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === "isError" || prop === "isPartial" || prop === "history" ||
              prop === "argsComplete" || prop === "hasResult") entryReads++;
          return Reflect.get(target, prop, receiver);
        },
      });
      mod.traceEntries.set("idle-entry", proxy);
      mod.breatheTick(piB);
      const firstReads = entryReads;
      entryReads = 0;
      mod.breatheTick(piB);
      check("idle breathe tick reuses cached liveness",
        firstReads > 0 && entryReads === 0, `${firstReads} -> ${entryReads}`);
      const bash = piB.tools.get("bash");
      const args = { command: "sleep 1" };
      const ctx = {
        args, toolCallId: "breathe-cache-live", invalidate: () => {},
        lastComponent: undefined, state: {}, cwd: "/repo", executionStarted: true,
        argsComplete: true, isPartial: true, expanded: false, showImages: true, isError: false,
      };
      bash.renderCall(args, theme, ctx);
      entryReads = 0;
      mod.breatheTick(piB);
      check("live tool transition invalidates liveness cache",
        entryReads > 0, String(entryReads));
    } finally {
      piB.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
    }
  }

  // 135. Detach indexing reads each session entry once per pass and does not
  // scan the trace registry for a fallback newest entry when there are no
  // thinking rows to place.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piD = createMockPi();
    factory(piD);
    try {
      mod.resetTraceState();
      mod.resetDetachState?.();
      mod.resetLabelsState?.();
      mod.captureWalkerTui?.({ children: [] });
      const rawEntries = Array.from({ length: 30 }, () => ({
        type: "message", message: { role: "user", content: [] },
      }));
      let elementReads = 0;
      const entries = new Proxy(rawEntries, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) elementReads++;
          return Reflect.get(target, prop, receiver);
        },
      });
      const sm = { getEntries: () => entries };
      let runIdReads = 0;
      const entryProxy = new Proxy({
        id: "detach-idle", runId: 1, toolName: "bash", original: {}, args: {},
        rowOpen: false, expanded: false, isError: false, isPartial: false,
        executionStarted: true, argsComplete: true, hasResult: true,
        turnSeq: 0, history: true,
      }, {
        get(target, prop, receiver) {
          if (prop === "runId") runIdReads++;
          return Reflect.get(target, prop, receiver);
        },
      });
      mod.traceEntries.set("detach-idle", entryProxy);
      mod.detachPass(piD, sm);
      check("detach index reads each session entry once",
        elementReads <= rawEntries.length, `${elementReads} reads for ${rawEntries.length} entries`);
      check("detach skips newestEntry scan when no thinking rows exist",
        runIdReads === 0, String(runIdReads));
    } finally {
      piD.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
    }
  }

  // 136. The 80ms breather only runs while live work exists; an idle
  // transcript sleeps on a slow timeout and wakes immediately on live work.
  {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const scheduled = [];
    globalThis.setTimeout = (fn, delay) => {
      const handle = { fn, delay, cleared: false, unref() {} };
      scheduled.push(handle);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      if (handle && typeof handle === "object") handle.cleared = true;
    };
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piT = createMockPi();
    let activated = false;
    try {
      factory(piT);
      activated = true;
      mod.resetTraceState();
      mod.resetLabelsState?.();
      const initial = scheduled.at(-1);
      check("idle breather starts on the slow cadence",
        !!initial && initial.delay === mod.BREATHE_IDLE_MS &&
          mod.BREATHE_IDLE_MS > mod.BREATHE_MS,
        JSON.stringify({ initial: initial?.delay, idle: mod.BREATHE_IDLE_MS, fast: mod.BREATHE_MS }));
      if (initial) initial.fn();
      const idleNext = scheduled.at(-1);
      check("idle breather keeps sleeping slowly",
        !!idleNext && idleNext.delay === mod.BREATHE_IDLE_MS,
        String(idleNext?.delay));
      const bash = piT.tools.get("bash");
      const args = { command: "sleep 1" };
      const state = {};
      const ctx = {
        args, toolCallId: "breathe-adaptive", invalidate: () => {},
        lastComponent: undefined, state, cwd: "/repo", executionStarted: true,
        argsComplete: true, isPartial: true, expanded: false, showImages: true, isError: false,
      };
      bash.renderCall(args, theme, ctx);
      const wake = scheduled.at(-1);
      check("live tool wakes the breather promptly",
        !!wake && wake.delay === mod.BREATHE_MS, String(wake?.delay));
      if (wake) wake.fn();
      const liveNext = scheduled.at(-1);
      check("live breather switches to the 80ms cadence",
        !!liveNext && liveNext.delay === mod.BREATHE_MS,
        String(liveNext?.delay));
      bash.renderResult({ content: [{ type: "text", text: "done" }] },
        { expanded: false, isPartial: false }, theme, { ...ctx, isPartial: false });
      if (liveNext) liveNext.fn();
      const settled = scheduled.at(-1);
      check("settled breather returns to the slow cadence",
        !!settled && settled.delay === mod.BREATHE_IDLE_MS,
        String(settled?.delay));
    } finally {
      if (activated) piT.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" });
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  }

  // 137. Hot render paths read Pi settings once per frame, not once per row:
  // getSettings() structured-clones the full settings object, so an open run
  // with k tool rows or a thinking shadow must share one snapshot per call.
  {
    const mod = await jiti.import(path.join(HERE, "index.ts"));
    const factory = mod.default ?? mod;
    const piG = createMockPi();
    const baseSettings = piG.getSettings;
    let settingsCalls = 0;
    piG.getSettings = () => {
      settingsCalls++;
      return baseSettings();
    };
    factory(piG);
    try {
      mod.resetTraceState();
      mod.resetLabelsState?.();
      mod.resetDetachState?.();
      mod.resetWrapState?.();
      mod.resetRowsState?.();
      const mkCtx = (toolCallId, args, state) => ({
        args, toolCallId, invalidate: () => {}, lastComponent: undefined, state,
        cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false,
        expanded: false, showImages: true, isError: false,
      });
      const tools = ["read", "bash", "grep", "find", "ls"];
      const argFor = {
        read: { path: "/tmp/a.txt" }, bash: { command: "echo hi" },
        grep: { pattern: "needle", path: "/tmp" }, find: { pattern: "*.js", path: "/tmp" },
        ls: { path: "/tmp" },
      };
      const components = [];
      for (let i = 0; i < tools.length; i++) {
        const name = tools[i];
        const state = {};
        const comp = piG.tools.get(name).renderCall(
          argFor[name], theme, mkCtx(`settings-${i}`, argFor[name], state),
        );
        if (i === 0) components.push({ comp, state, args: argFor[name], id: `settings-${i}` });
      }
      const owner = components[0].comp;
      // Open the shared run, then measure the paint that builds every row.
      owner.children[0].onMouse({ type: "click", button: "left" });
      settingsCalls = 0;
      owner.render(100);
      check("open run paints all rows", owner.children.length === tools.length + 2,
        String(owner.children.length));
      check("open run paint reads settings once",
        settingsCalls === 1, String(settingsCalls));
      settingsCalls = 0;
      owner.render(100);
      check("steady run frame reads settings once",
        settingsCalls === 1, String(settingsCalls));

      // A thinking row's render shadow must not re-read settings for each
      // branch it probes (relabel, standalone, mixed, inline, rail).
      const contentContainer = {
        children: [new Spacer(), new Text("Thinking...")],
        removeChild() {},
      };
      const thinkRow = {
        lastMessage: { role: "assistant", content: [{ type: "thinking", thinking: "deep thought" }] },
        hiddenThinkingLabel: "deep thought",
        outputPad: 1,
        isStreaming: false,
        contentContainer,
        children: [contentContainer],
        render: () => [" deep thought"],
        handleMouse: () => undefined,
        updateContent() {},
        setHiddenThinkingLabel(label) { this.hiddenThinkingLabel = label; },
      };
      mod.captureWalkerTui({ children: [thinkRow] });
      mod.reconcileThinkingLabels(piG);
      settingsCalls = 0;
      thinkRow.render(80);
      check("thinking row render reads settings once",
        settingsCalls === 1, String(settingsCalls));
    } finally {
      try { piG.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }); } catch {}
    }
  }

  // 138. A visible assistant stop line (tool-less error/abort, length)
  //      splits tool runs live and in history: rows after the error must
  //      not render inside the block above it.
  {
    const mod = await reuseIndex();
    resetTrace = mod.resetTraceState ?? resetTrace;
    const tools = new Map();
    const handlers = new Map();
    const piE = {
      registerTool: (t) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (e, h) => { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); },
      getSettings: () => ({ outputPad: 1, hideThinkingBlock: true }),
    };
    (mod.default ?? mod)(piE);
    const bash = tools.get("bash");
    const mk = (id, cmd) => ({ args: { command: cmd }, toolCallId: id, invalidate: () => {},
      lastComponent: undefined, state: {}, cwd: "/repo", executionStarted: true,
      argsComplete: true, isPartial: false, expanded: false, showImages: true, isError: false });
    bash.renderCall({ command: "echo before" }, theme, mk("err-live-1", "echo before"));
    const errMsg = { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." };
    await handlers.get("message_start")[0]({ message: errMsg }, {});
    await handlers.get("message_end")[0]({ message: errMsg }, {});
    bash.renderCall({ command: "echo after" }, theme, mk("err-live-2", "echo after"));
    const before = mod.traceEntries.get("err-live-1");
    const after = mod.traceEntries.get("err-live-2");
    check("tool-less error message splits live runs",
      !!before && !!after && after.runId !== before.runId,
      `${before?.runId}/${after?.runId}`);

    bash.renderCall({ command: "echo mid" }, theme, mk("err-live-3", "echo mid"));
    const abortMsg = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Operation aborted" };
    await handlers.get("message_start")[0]({ message: abortMsg }, {});
    await handlers.get("message_end")[0]({ message: abortMsg }, {});
    bash.renderCall({ command: "echo next" }, theme, mk("err-live-4", "echo next"));
    const mid = mod.traceEntries.get("err-live-3");
    const next = mod.traceEntries.get("err-live-4");
    check("tool-less abort message splits live runs",
      !!mid && !!next && next.runId !== mid.runId,
      `${mid?.runId}/${next?.runId}`);

    await handlers.get("message_start")[0]({ message: { role: "assistant", content: [], stopReason: "pending" } }, {});
    bash.renderCall({ command: "echo one" }, theme, mk("err-live-5", "echo one"));
    const errTools = { role: "assistant", content: [{ type: "toolCall", id: "err-live-5", name: "bash", arguments: { command: "echo one" } }], stopReason: "error", errorMessage: "boom" };
    await handlers.get("message_start")[0]({ message: errTools }, {});
    await handlers.get("message_end")[0]({ message: errTools }, {});
    bash.renderCall({ command: "echo two" }, theme, mk("err-live-6", "echo two"));
    const five = mod.traceEntries.get("err-live-5");
    const six = mod.traceEntries.get("err-live-6");
    check("tool-bearing error message does not split runs",
      !!five && !!six && six.runId === five.runId,
      `${five?.runId}/${six?.runId}`);

    // A length notice renders above the truncated message's own tools. Those
    // rows must move out of the run they joined during streaming, and later
    // tool-only turns merge below the notice instead of beside it.
    bash.renderCall({ command: "echo len-one" }, theme, mk("len-live-1", "echo len-one"));
    bash.renderCall({ command: "echo len-two" }, theme, mk("len-live-2", "echo len-two"));
    const lenMsg = { role: "assistant", content: [{ type: "toolCall", id: "len-live-2", name: "bash", arguments: { command: "echo len-two" } }], stopReason: "length" };
    await handlers.get("message_end")[0]({ message: lenMsg }, {});
    bash.renderCall({ command: "echo len-three" }, theme, mk("len-live-3", "echo len-three"));
    const l1 = mod.traceEntries.get("len-live-1");
    const l2 = mod.traceEntries.get("len-live-2");
    const l3 = mod.traceEntries.get("len-live-3");
    check("length message moves its own tools to a fresh run",
      !!l1 && !!l2 && l2.runId !== l1.runId, `${l1?.runId}/${l2?.runId}`);
    check("tools after length notice merge below it",
      !!l2 && !!l3 && l3.runId === l2.runId, `${l2?.runId}/${l3?.runId}`);

    const logic = await jiti.import(path.join(HERE, "logic.ts"));
    const entries = [
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "h1", name: "bash", arguments: {} }], stopReason: "toolUse" } },
      { type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "h2", name: "bash", arguments: {} }], stopReason: "toolUse" } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "h3", name: "bash", arguments: {} }], stopReason: "length" } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "h4", name: "bash", arguments: {} }], stopReason: "toolUse" } },
    ];
    const groups = logic.planToolRuns(entries, (n) => n === "bash");
    check("planner splits on tool-less error and length notice",
      JSON.stringify(groups) === JSON.stringify([["h1"], ["h2"], ["h3", "h4"]]),
      JSON.stringify(groups));
  }

  cleanupTestGlobals();
  restoreEnv();
  if (failures > 0) {
    console.error(`${failures} failure(s)`);
    process.exit(1);
  }
  console.log("PASS: collapse extension");
})().catch((error) => {
  cleanupTestGlobals();
  restoreEnv();
  console.error(`FAIL - ${error?.stack ?? error}`);
  process.exit(1);
});
