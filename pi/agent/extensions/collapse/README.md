# collapse

Compacts Pi's transcript into one-line tool rows and one-line thinking
blocks. Active only while **Thinking blocks: hidden** is on (`ctrl+t`).

At rest a run is one header, live or settled. Click the header to open
its rows; the header stays at the top (always `▾` once open, with the
spinner on the rows that are still active) and a `▴Collapse` footer closes
it again.

```
▸1 read · 1 bash · 1 thinking                       18s
```

After the click:

```
▾1 read · 1 bash · 1 thinking                       18s
▏read /home/abrai/dev-env/src/app.ts:10-20          5.3k
▏$ ls some/dist (timeout 25s)                       0.8k
▴Collapse                                          18s
```

Three levels, one meaning each:

- **Bold** is identity — the tool name (violet, red when the tool failed), and
  each command word of a `bash`/`powershell` row: the first word after the
  start, `;`, `&`, `&&`, `||`, or `|`. The prompt itself (`$`, `PS>`) is the
  tool, so it keeps the violet accent.
- **Plain** is the one specific thing the row acts on — file name, search
  pattern, path leaf, bare argument, the text inside quotes.
- **Dim** is everything else — directories, operators,
  flags, numbers, `$VAR` expansions, line ranges, timeouts, output sizes
  (right-aligned), and the summary of any tool without a dedicated renderer.

A resting live run shows a spinning braille wheel
(⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏, Pi Loader's own frames) in column 1; an open
run keeps the `▾` header and puts the wheel on each row whose tool is being
written or run, or whose thinking is streaming. The wheel is the
live-vs-settled distinction, and the count column never shifts. It runs on the wall
clock at Pi's 80ms cadence — same glyphs at the same speed, but on its own
phase. An 80ms timer pokes live runs so the wheel keeps turning even when
Pi's own cycle is quiet, including while one of their rows is open.
Phase lockstep with Pi's Working spinner was tried across r66-r72
(turn-anchored epoch, tick-phase tracking loop) and abandoned: Pi's tick
phase is not observable through the extension API, run-boundary events
do not fire reliably in harness-driven flows so no anchor survives a
session, and render-load jitter scatters the repaint phases a tracker
would need. Counts stay dim either way.
Settled rows are dim rail + dim count; failed rows keep the dim rail
with a red head.

```
▏read /a/b.txt:5-10                                5.3k
▏$ cd /path/to/thing && cat > /tmp/real/thing | tail -n 3   0.8k
```

`bash`/`powershell` rows are tokenized rather than styled by position:
`cd /path/to/thing && cat > /tmp/real/thing` reads as **`cd`**, dim
`/path/to/`, `thing`, dim `&&`, **`cat`**, dim `>`, dim `/tmp/real/`,
`thing`. Quoted operators are not syntax, and a mid-command `>` only dims —
it never promotes the following word to a command. Styling stops at 192
tokens / 2048 characters (the row can never show more), so a pathological
command cannot slow a repaint.

Long rows cut in the middle, so the head and the count survive. Every count
uses k units with one decimal, including short rows (`500` characters reads
`0.5k`, `42` reads `0.0k`); the column therefore has one grammar and a
stable width. The `k` is the whole suffix: counts carry no `ch`.

Every row's first glyph lands on column 2 — the same column as Pi's prose
(`outputPad`), hidden-thinking rows (`Text` pad) and stock tool cells
(`Box(1, 1)`). Column 1 carries a single dim cell rule (`▏`) with no space
after it, so it costs no width and the content still starts on column 2. A
run of rows therefore reads as one block — a continuous left margin, like a
blockquote — and a row still expands into its stock cell without its text
moving sideways.

Tool rows draw the rule themselves (dim, in their own line). Thinking rows
are Pi's `Text`, so the rule replaces that row's pad cell at render time
(instance-only shadow, current label only, fail-open): same width, label
still on column 2, and the rule takes the row's own style — Pi styles the
whole label with `thinkingText`, so the margin stays visually even. Rows
carrying Pi's OSC 133 marks keep them. With `outputPad = 0` a data row
draws no rule: content already starts on column 1, and a rule would push it
out of alignment. Header and footer controls still draw their marker in
column 1 at `outputPad = 0`; losing the only visible close/open affordance
is worse than shifting that control line one cell. A row is identified by its label appearing byte-for-byte (the
label carries the extension's own italic-off escape), so prose that repeats
the same visible text is left alone; the line must also end after the label,
so a wrapped or stale label simply loses the rule for a frame.

## Performance

The extension must never be the reason Pi feels slow, so every per-event and
per-frame path is bounded by the transcript or the row width — never by the
size of a tool argument or a thinking block:

- **Rows** are one string per render (~1µs), truncated to the terminal width.
  A generic row builds its primary + pairs in 0.005ms, and still 0.007ms when
  the arguments contain 7MB of text.
  `bash`/`powershell` styling stops at 2048 characters / 192 tokens; the
  summary collapses at most 4096 raw characters, so a 1MB command costs
  0.04ms instead of 33ms per repaint.
- **Thinking labels** are built from the head and tail windows of the block,
  so a 1MB block relabels in 0.007ms instead of 7.7ms. A resize relabels in
  place, in the frame it lands (no poll wait, no message rebuild).
- **Tool arguments** are compared by identity, then by a recursive bounded
  signature: every string contributes its length and head/tail, including
  strings nested inside arrays (`edit`), so a nested change is detected
  without `JSON.stringify`. Above 4096 characters only the displayed
  head/tail matters; an OPEN row uses exact JSON so a deep change cannot go
  stale while its stock cell is visible.
- **Generic summaries** stringify the head of a long argument, not the whole
  thing (1MB: 3.4ms → 0.008ms).
- **Tree passes** (labels, detach, wrap) are O(components), and they run on
  events plus one 1s poll — never per token.
- **Streaming touches only the live row.** Event walks refresh a cached row
  list and its live rows; each delta then labels at most that one row
  (~5µs on a 2,000-row transcript, versus a full tree walk per token before).
  Pi's own `updateContent` hook heals the spacer inside the update, so no
  deferred wrap pass is scheduled per delta. A streaming thinking with a
  home run is hosted provisionally by that run: the first delta scans for
  the host once, then each further delta updates the one item and, when the
  run is open, repaints that preview — measured at ~0.02ms per delta on a
  1,000-row transcript (~2ms for the first host scan).
- **Every run has its own revision.** A mounted tool does two Map lookups
  and an integer compare per frame; only a run's owner scans it, and only
  when that run's revision moves. A live argument delta repaints its own run,
  not every settled run (the old global revision caused exactly that storm).
  The breathe timer pokes live rows every 80ms; stream-driven repaints are
  capped at that cadence, while user clicks and completions paint
  immediately. A run of k tools costs O(k) per change, not O(k²) per frame.
- **Tokenized rows are cached per arguments object** (`bash` command
  segments, generic tool rows), because a run repaint must not re-tokenize
  every settled row. The styling pass stays per paint so theme changes apply.

Measured on a 2,000-row synthetic transcript: warm label pass ~4ms, wrap
pass ~10-12ms (both event/poll only), a streaming delta ~5µs, and a reused
run view ~0.02ms. Collapsed frames on this PC: 2,000 tools ≈8–11ms vs ≈5–7ms
stock; 8,000 tools ≈20–22ms vs ≈19–24ms stock. Expanded thinking reuses one
Markdown per block (10KB: 6.6ms → 0.04ms/frame; 50KB: 23ms → 0.02ms); the
slot's cache text is separate from the item's live text, so an open
streaming preview still calls `setText` on every delta. The
rail adds ~0.6µs per thinking row per frame. Registries are proportional to
the transcript (~2.3KB per tool row), and compaction prunes them.

## Behaviour

**One component per run.** Adjacent tool calls share a single component, so Pi
emits one blank line per run instead of one per tool. A run continues across
turn boundaries; only a turn whose visible prose renders above its tools
starts a new one — hidden thinking never splits, so consecutive think→tool
turns merge into one block and two collapsed headers are never adjacent
without a visible message between them. The plan comes from Pi's
compaction-aware context, not the raw branch: the newest summary renders
first, and the kept tools merge with the tools after it instead of splitting
into two touching headers. Rows therefore stay adjacent to whatever is
actually on screen, and consecutive tool-only turns are gapless. A message
that renders nothing — a custom message with
`display: false` (extension notifications) or a system message — never starts
a run: splitting there would leave a blank line with no content between the
rows.

**Render wrap.** The run owner's component still carries Pi's hardcoded
leading blank line, which no renderer can suppress — so the extension shadows
the instance's `render` (drop a single leading `""`) and `handleMouse`
(re-base y by +1, matching Pi's y-1 delegation). The strip is conditional:
it applies only when the previous sibling renders a hidden thinking label
(or is another tool row) with nothing else between — after prose, or as a
first child, the blank is kept byte-identical, and clicks on a kept blank
keep stock hit behavior. Only the run owner is ever wrapped; foreign tools,
default-shell components, and visible-thinking mode are skipped, and visible
mode self-bypasses inside the wrapped render, so toggling thinking visible
restores stock spacing with no unwrap pass.

**Spacer surgery.** Mirror image below the block: when an assistant row whose
first rendered line is a thinking run — collapsed or expanded — opens
directly under a tool row, its leading `Spacer(1)` is removed via public
`removeChild` on its `contentContainer`. Prose-first rows, non-tool predecessors, and visible
thinking (which renders `Markdown`, failing the label check) are never
touched — a visibility toggle rebuilds the children and self-heals. Both
directions are pure tree structure, evaluated per render, so a sibling
streaming from thinking into prose flips the verdict live. Convergence is
immediate, not polled: the walker factory schedules a pass for the tick
right after the capturing render commits (post-reload rows settle in
milliseconds), and every thinking row carries an `updateContent` shadow
that re-heals its spacer synchronously after Pi's own rebuilds
(streaming deltas, click-toggles). No Pi sources
are touched and no prototype is modified. `/collapse` reports the live wrap:
`wrap: active (total N wrapped, M spacer(s), K synced; last pass ...)`.

**Transcript rebuilds are safe.** Startup, compaction, session switch, fork and
tree navigation re-render history. During a rebuild each historical tool gets
its own run, so old rows never move; then the plan merges contiguous groups
(split on user and agent-to-user messages, visible stop lines — tool-less
error/abort rows and truncation notices — and visible customs; thinking never
splits a group) and live turns below resume merging. A visible stop line splits
live runs too (`message_end`): a tool-less error/abort starts a fresh block
below its line, and a length-truncated message's own tool rows move below its
truncation notice while later tool-only turns still merge there. Stashed
thinking state follows those run reassignments: a thinking detached between
the history render and the deferred plan keeps its preview instead of pointing
at a run that no longer exists.

**Click depth.** Every run rests as one header line, live or settled
(`▸4 read · 1 thinking`, duration right; a live run shows its wheel in
column 1 while it streams). The header copy is Pi's grey italic, the same
voice as a thinking block, so every collapsed block reads as one quiet
layer; the marker keeps the accent. Clicking the header opens the
per-row view: the header always flips to `▾` and stays on top, active rows
spin their own wheels, and a `▴Collapse` footer (same grey italic as the
header) is appended below. Closing
the run resets any row or thinking preview the user had opened, so opening
it again starts from the one-line view. A one-row run is the same block in
every state: settled or live, tool or thinking, it still has a header and
the same click depth. A standalone `▸N thinking` block follows the same
depth: its header opens `▾` + one preview row + `▴Collapse`, the preview
expands the full thinking text in place with Pi's Markdown renderer and
thinking style, and the footer closes it. An opened block stays open across
Pi's streaming message copies (same timestamp) and the final copy; only a
reused row carrying a genuinely new message starts closed. The block keeps
Pi's blank spacer above its header, so it never glues itself to a preceding
row. A thinking preview inside an opened run renders its full text the same
way, so hidden thinking matches a visible thinking block once expanded.
(A row whose thinking is followed by its prose keeps the prose mounted
below the same header-preview-footer block: the block replaces the hidden
label line, its wheel stops once prose starts, and its header/preview/footer
keep the pure block's click depth without ever hiding the prose. Rows whose
prose comes before the thinking, and standalone rows carrying Pi's own
abort/error line, keep the prose/stop line intact and cycle only the label
line through label → preview → full text → label.)
Each row opens its stock cell at the depth Pi currently asks for:

| Pi (ctrl+o) | At rest | After click |
| --- | --- | --- |
| collapsed | one-liner | stock collapsed cell |
| expanded | one-liner | stock expanded cell |

Toggling `ctrl+o` re-depths an open row without another click; clicking it
again closes it. Both depths are byte-identical to a real
`ToolExecutionComponent` (pinned by tests, `edit` included).

An opened row runs the tool's own call *and* result renderers even for
self-shell tools. That is not optional: Pi's renderers can be stateful
across the pair — `edit` writes its diff into the call component stashed in
`context.state` from inside `renderResult`, whose own output is usually
empty. Skipping the result renderer would leave an expanded `edit` row as a
bare header with no diff.

**Thinking-row detach (on by default).** Pi's thinking row is
unconditional given visible thinking, so the only way to merge thinking into
the gapless tool block is to detach the thinking from the transcript tree
via the public `removeChild` — no message edits, no patching. Opt out with
`COLLAPSE_HIDE_THINKING=0`. Three rules keep it safe: the SAFE predicate
(`isSafeToDetach`, a mirror of Pi's own renderer — no visible text, every
thinking run hidden, a completed message, and no length / tool-less abort /
error line) means a detach hides nothing but hidden-label rows. Mixed messages (visible prose plus hidden thinking — the common turn)
partial-detach instead: only the thinking toggle children leave the row, the
prose stays mounted, and the run still counts the thinking. Partial needs a
completed message (streaming labels never flicker), our own label on the row
(never stock, so visible thinking can never match), and every thinking run
hidden. The label proves ownership by carrying the head of the preview
derived from that message's own thinking text, or by being our standalone
block (`▸N thinking` / wheel) whose hidden-label child is exactly the one
removed — never by a middle ellipsis, which a short thinking does not have
(requiring one vetoed every short row and left its label visible above the
block). A lone thinking row with no host tool attaches to the nearest tool
run in transcript order (next preferred, else previous) so its preview
still has a home — except at the live edge: a thinking row whose message
is not yet persisted never attaches across a turn-resetting boundary
(user message, session switch, foreign tool — its tools have not rendered
yet; the poll would otherwise teleport it into the previous turn).
Same-turn content splits (trailing prose) never strand: the pass defers
only across hard boundaries and retries once the turn's tools land. A host
toolCall in the same message is direct evidence and always counts — even
when its component has not mounted yet (the tool arrived in this same
delta but Pi's UI listener runs after the extension handler): the message
already names the future run (history plan, else the join pointer), so the
thinking hosts there immediately, anchored before the tool that is about
to appear, instead of lingering outside the block until a tick. Settled
history keeps the old behavior. A re-detach moves the text
(latest placement wins — Pi rebuilds re-add removed rows) instead of
stacking duplicates across runs; and the replacement preview row (one per
hosted thinking block, starting with real text and middle-truncated once by
the row itself, with its size on the right, click to expand the full
stashed text, styled like Pi's thinking block; a click expands or collapses
that one line, and every preview toggles independently) renders iff the
detach is confirmed — a miss degrades to the stock Pi row, never a
duplicate.
Previews interleave with the tool rows in transcript order (each thinking
anchors to its neighboring tool); walk-blind thinkings keep the legacy top
position. Placement never crosses a visible message: a thinking attaches
only within its own segment (nearest in-segment tool run, next preferred),
and a thinking past prose from every tool stands alone as `N thinking`
instead of teleporting into a later block. Mounted tree order and entry
order each veto a crossing: trees hold the live rows entries have not
landed yet, entries hold the settled rows no longer mounted.

**Live thinking joins its block while it streams.** A thinking-only message
that is still streaming is hosted provisionally by the run it will join:
its Pi row's hidden label is emptied (so Pi draws no separate line) and the
run's trace renders the growing preview. It attaches to its own message's
tool when that tool mounts (before the tool), else backward to the newest
current run after its last tool. When prose begins after the thinking (the
answer is streaming), the row stays hosted: the thinking is already done,
so the block header and preview stop spinning while the prose stays mounted
below, and the live and settled layouts agree from the first answer token.
Prose arriving before the thinking (or a lost turn) releases the host, and a
completed message hands the provisional item to the completed detach before
the next frame; the completed detach replaces the provisional item, so live,
resume, and restore agree and no thinking is counted twice. Any failure
restores the stock row (fail-open).
A streaming thinking with no host yet is already a collapsed block in
place: wheel, `N thinking`, and elapsed time, with the text hidden. Once
prose starts after that thinking, the block is done: the wheel stops, the
header shows `▸N thinking`, the elapsed span freezes while the answer
streams, and the prose stays mounted below the block at the same
header-preview-footer depth. The first delta may still show Pi's stock
`Thinking...` before its region exists; from the next delta on, the block
owns the line. If a run can host it, the block disappears into that run and
the preview text appears only inside an opened run. This keeps the latest
thinking a single line instead of a growing prose row.

The count updates while streaming; a closed header repaints only when the
count or its all-inclusive clock changes, an open one on every delta.

Every mounted member of a run gets a self-healing view: it resolves its
run and owner on each render and repaints when they move, so a history
re-plan (session_start) can never leave a stale grouping on screen. That
is what makes both resume orders (`pi` and `pi -r`) converge on the same
transcript.

A message Pi is still streaming carries `stopReason: "pending"`. That value is
truthy but the message is NOT complete: prose can arrive later in the same
message. Treating it as finished removed the row whole, so the live screen
lost assistant prose (the row was detached before its text landed) while a
resume showed it again — the "messages disappeared live" report. Only a
terminal stop reason counts as completed, and a streaming row is never
removed. The wrap's previous-sibling lookup also resolves at render time:
detaching a row above changes the sibling order, and a captured index made a
block strip Pi's separator after prose (live one line shorter than resume).

Two more rules keep live and reloaded sessions identical. A message that is
still streaming is never removed whole: its prose can arrive after the
thinking, and removing the row lost that prose (the block then started below
it, and the header flickered between a label and the collapsed cell). And a
thinking that precedes its OWN message's prose stays in the row as the
`▸N thinking` block above that prose (a wheel only until the prose starts;
its header-preview-footer block opens above the prose) when the run's block
mounts below that row (Pi mounts a message's own tool component after the
whole row).
When the run began at an earlier tool, its block already sits ABOVE the row:
the thinking detaches into that block instead, which is still above the
prose. A thinking that arrives after prose never attaches backward across
that prose into an earlier block; it stands below the prose (or joins a
later block). A thinking that arrives after an earlier block's tools still
attaches backward into it.

Parity on a real transcript: `node replay/parity.cjs <session.jsonl>
[--turns N] [--order-turns N]` replays the last N completed turns three ways
(live, quit -> resume, /reload) and checks that they render the same
collapsed AND opened screens, that no two run blocks touch, and that
thinking:hidden and thinking:visible put prose and tools in the same
transcript order. The whole session can be checked structurally
(`--turns 200`); order probes are substring matches, so a transcript that
quotes its own screenshots is only ordered on the newest `--order-turns`
turns (default 8), where each fragment is unique. A standalone
`▸N thinking` (wheel while streaming) directly under a run is the intended
shape for a thinking followed by its own message's prose: the standalone line
is that message's first line, not a second run block. The same
invariant lives in the replay suite: the two resume orders keep the same
spacing (Pi appends on rebuild, so a remounted row could carry two leading
spacers instead of one).

Replay a real session's live path with
`node replay/from-session.cjs <session.jsonl> --turn N [--rows]`: it rebuilds
the op stream (deltas, tool starts, results, poll ticks) and prints the
screenshot plus each row's render, which is how the live-only divergences
above were found.

Run boundaries are visible content only. A prose-only assistant message
breaks the run (it renders a row of its own); a thinking-only message never
does; trailing text in a message that has tools renders below its rows and
changes nothing. A thinking followed by ITS OWN message's prose never joins a
block that mounts below that prose (the preview would read as if the thinking
happened after the prose): it stands alone above it as `N thinking`. This
holds even when the message also carries the tool call — the tool component
mounts after the whole row, so the prose still lands in between. The deferred startup plan settles on the first poll, which
can land mid-turn: it preserves the grouping of the live entries it did not
name and leaves the run pointer on the newest live run, so one segment never
splits into adjacent blocks. A switch/fork/seal already starts a new run, so
those tools never continue the previous session's.

Spacing is Pi's: its self shell emits the separator blank before a block and
the render wrap strips it only when the block glues to a thinking label or
another tool row. The extension's own container stays free of spacing, so
prose above always keeps its blank line. A thinking row means a row
with thinking content — prose-only rows are never walked as thinking rows,
so skip counts stay honest.
A completed thinking with nowhere to go (no tools in any reachable run)
collapses in place as `▸1 thinking  1m54s` instead of lingering — same
header shape, frozen at completion; while it streams the marker is the
wheel and the elapsed time ticks. Clicking the header opens the block
preview (`▾`, a middle-truncated line with its size, `▴Collapse`) instead
of expanding Pi's hidden label immediately; clicking the preview then shows
the full text. A preview whose thinking already grew its own (traced) tool
is done: the tool row keeps the wheel while it builds/executes, and the
preview settles to the rail — only a preview with no tool yet (or whose
tool has not mounted) still spins. The standalone label is also the block's ownership proof:
when Pi hands the row a fresh final message object, the block stays a block
instead of reverting to Pi's native full-text click. The hidden-label
`MouseRegion` is also patched directly, so a historical row that loses the
instance shadows still opens the block rather than Pi's full text. A streaming thinking
that later gains a host gives up this block to the run; an unsafe conclusion
(a length stop, for example) falls back to the stock preview instead. A
tool-less abort/error is only unsafe for whole-row detach (which would
erase Pi's "Operation aborted" / "Error: ..." line): the thinking still
joins its run through partial detach while that line stays mounted, so an
interrupted thinking never strands outside its block. Detach runs on
`message_end` / `turn_end` / `session_start` (history backfill) plus the
1-second poll tick, which heals any rebuild path within a second. Messages
are never edited, so history, replay, compaction, and reload backfill keep
full reasoning. `/collapse` reports `hidden: N run(s)`.

**Thinking label.** Per row, via a tree walk — never the global setter.
Pi's `setHiddenThinkingLabel` applies one string to every assistant row — and
calls `updateContent`, which re-creates every Markdown block of the message —
so the extension does not use it for a normal write. Instead it walks the
public TUI tree (from the widget factory handle) and rewrites each thinking
row's *own* label from its *own* message, on `message_start` /
`message_end` / `tool_execution_start` / `turn_end` / `session_start`
(history backfill).
Reconciling is idempotent: a row already labeled for its current message is
skipped, and a clobbered row heals on the next pass. If the tree shape ever
stops matching, the walk bails silently and rows keep Pi's stock
`Thinking...`; `/collapse` reports `thinking walk: active (N row(s))` or the
inactive reason. (The pure preview helpers stay in `logic.ts`, tested.)

The count is not italic. Pi renders the label as
`theme.italic(theme.fg("thinkingText", label))` — the whole string — so the
extension ends the italic run from inside the label, just before the count.
`SGR 23` cannot do that job: Pi's italic is chalk, and chalk 6 rewrites every
copy of its own close code in its input into close+open, which re-enables the
italic immediately. The label therefore uses `SGR 23;23` — the same attribute
twice, which chalk does not recognise as a close, which terminals apply left
to right, and which leaves the foreground colour alone. Escape bytes add no
visible width, so right alignment is unchanged. `tests/pi-internals.test.sh`
pins both the Pi wrapper and chalk's rewrite, so a change on either side fails
the test instead of silently bringing the italic back.

The label is sized from `process.stdout.columns`. Pi has no resize event and
the poll runs once a second, so waiting for the poll would leave stale
truncation on screen for up to a second. Instead the row's own render — the
first thing that sees the new width — rewrites the label before drawing that
frame, so a zoom is correct in the frame it lands. The poll stays as the
safety net for rows that are not rendering.

The write is a string replacement inside Pi's label `Text` (the styled string
is `theme.italic(theme.fg("thinkingText", label))`, so swapping the label
keeps Pi's styling exactly), never `setHiddenThinkingLabel`: that calls
`updateContent`, which rebuilds the message's Markdown and is what made a
resize lag for seconds on a long transcript. Every hidden-label run in the
message is patched. If a row's shape is unexpected the setter is used as the
fallback, so a Pi change costs speed, never correctness.

**Live block while thinking.** The label is also written on
`message_update`, so an unhosted thinking becomes a collapsed block (wheel,
`N thinking`, elapsed time) as the model thinks instead of showing a
growing text row. Rows are matched by their own `isStreaming` flag, not by
event identity: an extension handler can run before interactive-mode
applies the delta, so the row's message is then one delta behind the
event's, and an identity check would never match (leaving the stock label
up for the whole thinking phase). The label is computed from the row's own
message for the same reason. Writes happen inline and again from the
deferred pass (which runs after the event chain, when the row already holds
the delta), so event ordering cannot defeat it, and they are throttled to
~10/s per row so the row is not rebuilt on every token. Pi renders no
thinking region at all until a block has non-empty text, so the first delta
may still show stock `Thinking...`; the next one lands the block. Labels
written while streaming are not cached, so the settle pass always
recomputes the final time; `/collapse` reports the live write count. Once a
run can host the row, the block is replaced by that run and its preview is
shown only when the run is open.

**Any tool, not just the built-ins.** Tools from other extensions and MCP
servers render through the same row pipeline as soon as they hand over their
definition. Pi's public tool listing exposes only metadata (name, description,
schema), never `execute` or the renderers, so collapse cannot take a foreign
tool over by itself. The owner opts in with one line at registration:

```ts
const wrap = (globalThis as any).__collapseWrapTool;
pi.registerTool(typeof wrap === "function" ? wrap(definition) : definition);
```

`subagents` does exactly this, so `spawn_agent`, `check_subagents`,
`send_to_subagent` and `cancel_subagent` collapse like `read` or `bash`.
A definition without renderers gets synthesized ones that mirror Pi's own
fallbacks, so the opened and visible cells are stock: the call is the
`key=value` argument line when collapsed and one `key: value` per line when
expanded, and the result is the output text previewed to ten lines
(`... (N more lines, ctrl+o to expand)`) or in full when expanded. The row
itself stays collapse's one-line summary. The argument that names what the
tool acts on is hoisted and shown plain (`name`, `target`, `targets`,
`description`, `title`, `query`, `url`, `path`, `file_path`, `pattern`,
`prompt`, `task`, `message` — first one present wins; `targets` joins with
commas); every other argument follows as a dim `key=value` pair in the tool's
declared order, filled to the row width and cut inside the last value, never
mid-key. Values are one line: strings flatten and quote, numbers and booleans
stay bare, collections are compact JSON, `undefined` is skipped. A long value
costs its head only, and pair collection stops at 512 characters, so a row is
never built from a megabyte. When no argument is telling, the pairs alone are
the row, so a collapsed row is never emptier than stock. Definitions with
their own renderers keep them, wrapped in the shared chrome. `/collapse` lists
any tool that never opted in.

**Live headers show elapsed time.** A resting header carries the block's
full duration on the right; a streaming one carries the time so far (ticking
with the wheel), never arg chars — the right column is always time. The
span runs from the first visible tool call or thinking block to the end of
the last tool result or completed thinking. A call being written starts the
clock before execution does; a thinking lead before the first tool and a
thinking tail after the last both count. The open header and the `Collapse`
footer read the same clock once per paint, so they cannot disagree at a
second boundary. A standalone `▸N thinking` block uses its message's own
start and `durationMs`, so it always carries a time too (including `0s` for
a sub-second block) instead of leaving the right column empty; while it
streams, its marker is the wheel. Opening a tool row uses that tool's own
event duration, never the duration of the run's first row. **Failures
surface at rest:** the header
appends a red `N error` when any row in the run failed, so a broken tool is
visible without opening the block.
`/collapse` reports the last detach pass (`walked N (T thinking, M tools);
attached A; skipped S`) with one counter per outcome, including `streaming`,
`ownprose`, and `prosebefore`: a `nohome` that never drops to zero means the poll is not
seeing the tools.

**Live rows.** Until a call has a result, an open run's row also streams
the arguments its summary hides — the `write` body, both sides of an `edit`, the
`bash` description, `grep`/`find` flags — as the same dim `key=value` pairs,
in declared order, filling the row. When they do not all fit and the row
hides text, the right column reports the argument text written so far
(`1.9k`) instead of waiting for a result count: on a long body the visible
head stops changing, so the count keeps climbing while the wheel in column 1
shows the call is still alive. Text
that fits needs no badge, so short calls show no count. When the result
arrives the pairs drop away and the row settles back to the canonical
one-liner with the result count. Generic rows already carry every argument,
so they are unchanged. The cost is bounded by the row, not the argument:
values are sliced to their head, only `length` is read for the count, and a
5MB body renders in 0.007ms.

## Diagnostics

`/collapse` reports the loaded revision, the mode, the newest run's row count,
recent run boundaries, the thinking-label source (`default (Pi stock)`), and
the render-wrap status.
If rows show an unexpected gap, the boundary list names what split them.

## Layout

| File | Responsibility |
| --- | --- |
| `index.ts` | registration, events, poller, breather, `/collapse` diagnostics |
| `rows.ts` | row painting, the stock cell a row opens, tool wrappers, the opt-in slot for foreign tools |
| `trace.ts` | run registry, boundaries, history phase, planned-run application, diagnostics |
| `settings.ts` | read-live Pi settings (`hideThinkingBlock`, `outputPad`, columns) |
| `labels.ts` | tree-walk per-row thinking labels (settle + live block), standalone/mixed blocks, label regions, walker widget, reconcile |
| `line.ts` | shared one-line renderer, thinking Markdown, run headers, tool rows, footers, and standalone blocks |
| `detach.ts` | thinking-row detach (on by default; `COLLAPSE_HIDE_THINKING=0` opts out) |
| `wrap.ts` | per-instance render wrap deleting the run owner's leading blank, row update sync |
| `tree.ts` | duck-typed TUI node helpers shared by wrap/detach/labels (`classNameOf`, `isSpacerLike`, `isHiddenThinkingRegion`) |
| `logic.ts` | pure helpers (summaries, truncation, label sizing, tool run planning, tool timings, context entries) |

Registry entries are pruned when `session_start` names the current branch:
registrations from a previous session cannot blank a row that is still on
screen, and their args/results/thinking text stop living for the rest of the
process. The prune keeps every `toolCall` id in the branch, timed or not, so
a history rebuild without timestamps (the common case) never drops a visible
row. Within a session, size stays proportional to the transcript.

## Tests

```
node logic.test.cjs      # pure helpers
node collapse.test.cjs   # renderers, trace behaviour, click depth, diagnostics
node replay.test.cjs     # headless Pi: real components, scripted transcripts
node replay/real-session.test.cjs  # actual AgentSession + extension loader + tool loop
./typecheck.sh           # strict tsc against the installed Pi release
```

The Node suites run on plain Node via `jiti`, with the installed Pi
bundle aliased; no network and no real terminal required. The logic,
collapse and replay suites exercise the extension through its own APIs and
the replay harness; `real-session.test.cjs` loads it through Pi's real
`DefaultResourceLoader`, binds a real
`AgentSession`, and drives Pi's real agent loop with a fake provider
stream (including one real `bash` call). `typecheck.sh`
generates a temporary `tsconfig` from the current Pi install (its path is
per-machine), so it needs `tsc` or `npx`; it is the check that catches
undefined identifiers such as the former `isSpacerLike` reference. The replay driver renders
with real ANSI (not the marker theme the unit tests use), because marker tags
count as visible characters and would narrow every row.

## Replay harness (`replay/`)

Fake rows lie: they cannot reproduce unmounted settled rows, persistence
timing, or the extension's own components hiding tools from the walk.
The replay driver mounts the REAL `AssistantMessageComponent`,
`UserMessageComponent`, `ToolExecutionComponent`, and
`CustomMessageComponent` classes and the extension's own wrapped tools,
feeds them a scripted transcript, and screenshots the chat with
`component.render(width)`. No terminal is needed. Pi's event dispatch and
persistence order is emulated, but it is asserted: extension handlers run
before the UI listener, and `message_end` sees the branch BEFORE
`SessionManager.appendMessage`. The session manager exposes `getBranch`,
`getEntries`, and `buildContextEntries` over the same entry array, and the
driver mounts from the compaction-aware context just like Pi. `restore`
emits `session_start(reason="startup")`, `restoreLate` emits `reason="resume"`,
and `/reload` loads a fresh extension module, clears state, mounts the rebuilt
chat, then emits `session_start(reason="reload")`; it does not reuse the old
module.

```
node replay/record.cjs <session.jsonl> [--from N] [--to N] [--out <name>]
# sessions live in ~/.pi/agent/sessions/--<cwd-with---as->--/
```

Phases mirror a real session: `restore` (entries load before
`session_start`, then mount oldest-first, then converge over poll ticks),
live ops (`user`/`custom`/`start`/`thinking`/`text`/`tool`/`end`/`abort`/
`pending`/`result`/`turn`/`tick`), and `reload` (fresh module, rebuild from
the same entries — the dump must be identical). Fixtures live in `replay/fixtures/`; sanitize recorded ones
before committing (thinking blocks can carry secrets). The driver takes
the REAL production poll tick (`collapseTick`: settle plan, detach, wrap,
relabel) so order bugs surface here, not in production.

The scripted host is still an emulation: it does not construct Pi's
`InteractiveMode`, terminal, mouse router, or extension runner. The
parity checker therefore reads the real transcript and asserts that it
recognized at least one current block marker; a stale `>`-only detector
used to pass every check vacuously. `real-session.test.cjs` is the
end-to-end complement for loading, session start, persistence order, tool
execution, widget registration, and reload.
