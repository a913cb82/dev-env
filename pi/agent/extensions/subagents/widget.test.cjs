// Tests for the subagent status footer (widget.ts): one line per outstanding
// descendant, plus every visible row's ancestry — a live grandchild must never
// render as a root-level run after its parents are collected. No API calls.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execSync } = require("node:child_process");

// Generation-token read counter for the shared-cache refresh test. Installed
// before jiti imports node:fs, which captures named function exports.
let countGenerationReadsFor = null;
let generationReadCount = 0;
const realReadFileSync = fs.readFileSync;
fs.readFileSync = function (...args) {
	if (countGenerationReadsFor !== null && String(args[0]) === countGenerationReadsFor) generationReadCount++;
	return realReadFileSync.apply(this, args);
};

function findPiRoot() {
	if (process.env.PI_ROOT) return process.env.PI_ROOT;
	// The managed install records its version; ~/.pi/agent/bin/pi is a shell
	// launcher, so walking up from it lands on ~/.pi rather than the package.
	try {
		const version = fs.readFileSync(path.join(process.env.HOME, ".pi/agent/install/current-version"), "utf8").trim();
		const root = path.join(process.env.HOME, ".pi/agent/install/releases", version,
			"node_modules/@earendil-works/pi-coding-agent");
		if (fs.existsSync(path.join(root, "dist", "modes"))) return root;
	} catch { /* fall through to the legacy layout */ }
	// Legacy: the launcher used to point into the package itself.
	const real = fs.realpathSync(execSync("command -v pi", { encoding: "utf8" }).trim());
	let dir = path.dirname(real);
	while (dir !== path.dirname(dir) && !fs.existsSync(path.join(dir, "dist", "modes"))) dir = path.dirname(dir);
	return dir;
}
const PI = process.env.PI_ROOT || findPiRoot();
// Deps are nested under the pi package before 1.5.x and hoisted to the release
// root afterwards, so resolve through Node instead of assuming a layout.
const vreq = (id) => require.resolve(id, { paths: [PI] });
const { createJiti } = require(vreq("jiti"));

const HERE = __dirname;
const jiti = createJiti(__filename, {
	interopDefault: true,
	fsCache: false,
	moduleCache: false,
	alias: {
		"@earendil-works/pi-coding-agent": path.join(PI, "dist", "bundle", "index.js"),
		"@earendil-works/pi-tui": vreq("@earendil-works/pi-tui"),
		typebox: require.resolve("typebox", { paths: [PI] }),
	},
});

let failures = 0;
function check(name, cond, extra) {
	if (cond) console.log(`ok - ${name}`);
	else {
		failures++;
		console.error(`FAIL - ${name}${extra !== undefined ? `: ${extra}` : ""}`);
	}
}

(async () => {
	const registry = await jiti.import(path.join(HERE, "registry.ts"));
	const widget = await jiti.import(path.join(HERE, "widget.ts"));
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
	const now = new Date().toISOString();
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
	const rec = (runId, parentRunId, status, depth, startedAt = now) => ({
		version: 1, runId, parentRunId, rootRunId: "root", sessionId: `s-${runId}`,
		name: runId, task: "t", cwd: "/tmp", model: "prov/m", thinking: "xhigh",
		depth, maxDepth: 3, status, usage: { ...usage }, startedAt, updatedAt: now,
	});
	registry.saveRecord(dir, rec("top", "me", "completed", 1));
	registry.saveRecord(dir, rec("mid", "top", "completed", 2));
	registry.saveRecord(dir, rec("bot", "mid", "running", 3));
	registry.saveRecord(dir, rec("m2", "top", "running", 2));
	registry.saveRecord(dir, rec("m2a", "m2", "running", 3));
	// Collect the parents (as if their results were delivered to their owners).
	for (const id of ["top", "mid"]) {
		const row = registry.readRecords(dir).find((r) => r.runId === id);
		registry.markRecordResultState(dir, row, "resultsDelivered");
	}
	const tui = { requestRender() {} };
	const theme = { fg: (color, text) => text };
	const foot = new widget.SubagentStatusWidget(tui, theme, dir, "me");
	const lines = foot.render(200);
	check("footer keeps collected parents of a live descendant", lines.length === 5, JSON.stringify(lines));
	check("grandchild guides follow a non-last parent", /^│  └─ /.test(lines.find((line) => line.includes("m2a")) ?? ""), JSON.stringify(lines));
	check("roots render bare", /^✓ top /.test(lines[0]), JSON.stringify(lines));
	check("siblings share timestamps so names break the tie", lines[1].includes("m2") && lines[2].includes("mid"), JSON.stringify(lines));
	// Siblings sort by creation time, oldest first, regardless of name.
	const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
	const mkRec = (runId, startedAt) => ({
		version: 1, runId, parentRunId: "me", rootRunId: "root", sessionId: `s-${runId}`,
		name: runId, task: "t", cwd: "/tmp", model: "prov/m", thinking: "xhigh",
		depth: 1, maxDepth: 3, status: "running", usage: { ...usage }, startedAt, updatedAt: now,
	});
	registry.saveRecord(dir2, mkRec("zeta", "2026-01-01T00:00:00.000Z"));
	registry.saveRecord(dir2, mkRec("alpha", "2026-06-01T00:00:00.000Z"));
	const timeLines = new widget.SubagentStatusWidget(tui, theme, dir2, "me").render(200);
	check("siblings order by creation time", timeLines[0].includes("zeta") && timeLines[1].includes("alpha"), JSON.stringify(timeLines));
	check("non-last child uses mid branch", /^├─ /.test(lines[1]), JSON.stringify(lines));
	check("last child uses end branch", /^└─ /.test(lines[2]), JSON.stringify(lines));
	check("grandchild guides follow a last parent", /^   └─ /.test(lines[3]) && lines[3].includes("bot"), JSON.stringify(lines));
	check("no via parent suffix", lines.every((line) => !line.includes("via")), JSON.stringify(lines));
	check("model shows short id plus thinking level",
		lines.every((line) => line.includes("m:xhigh") && !line.includes("prov/") && !line.includes(" · xhigh")), JSON.stringify(lines));
	// Control: once the descendants drain too, the footer clears.
	for (const id of ["bot", "m2", "m2a"]) {
		const row = registry.readRecords(dir).find((r) => r.runId === id);
		registry.saveRecord(dir, { ...row, status: "completed", updatedAt: new Date().toISOString() });
		const done = registry.readRecords(dir).find((r) => r.runId === id);
		registry.markRecordResultState(dir, done, "resultsDelivered");
	}
	foot.invalidate();
	check("drained chain clears the footer", foot.render(200).length === 0, JSON.stringify(foot.render(200)));
	foot.dispose();
	// Disk half of durable observation: a dismissal sidecar survives fresh
	// processes, so quit+resume restores it (the startup path that dropped it
	// took the viewer from an uninitialized runtime - now explicit).
	// Uncollected terminal rows terminal over 10 minutes stay out of the
	// footer; fresh orphans still show. Age comes from the record, so a fresh
	// widget (or a fresh session after reload) hides old rows on first render.
	const elevenAgo = new Date(Date.now() - 11 * 60000).toISOString();
	registry.saveRecord(dir, { ...rec("oldp", "me", "completed", 1), updatedAt: elevenAgo });
	registry.saveRecord(dir, { ...rec("oldc", "oldp", "failed", 2), updatedAt: elevenAgo });
	registry.saveRecord(dir, rec("freshc", "oldp", "failed", 2));
	const foot2 = new widget.SubagentStatusWidget(tui, theme, dir, "me", {});
	const firstLines = foot2.render(200);
	check("footer hides the old row at once", !firstLines.some((line) => line.includes("oldc")), JSON.stringify(firstLines));
	check("footer keeps the fresh orphan", firstLines.some((line) => line.includes("freshc")), JSON.stringify(firstLines));
	foot2.dispose();
	// Cancelled rows must never wear the completion tick: a ✓ still reads as
	// "done" in the tree. Cancelled wears ✗ like failed, but faded grey
	// (dim) instead of red (error): same shape, visibly retired.
	const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
	registry.saveRecord(dir3, rec("done", "me", "completed", 1));
	registry.saveRecord(dir3, rec("cx", "me", "cancelled", 1));
	registry.saveRecord(dir3, rec("fx", "me", "failed", 1));
	const foot3 = new widget.SubagentStatusWidget(tui, theme, dir3, "me");
	const glyphLines = foot3.render(200);
	check("cancelled row wears no tick", !glyphLines.some((line) => line.includes("cx") && line.includes("✓")), JSON.stringify(glyphLines));
	check("cancelled row wears the cross", glyphLines.some((line) => line.includes("✗") && line.includes("cx")), JSON.stringify(glyphLines));
	check("completed row keeps the tick", glyphLines.some((line) => /^✓ done /.test(line)), JSON.stringify(glyphLines));
	check("failed row keeps the cross", glyphLines.some((line) => line.includes("✗") && line.includes("fx")), JSON.stringify(glyphLines));
	foot3.dispose();
	const ctheme = { fg: (color, text) => `<${color}>${text}</>` };
	const foot3c = new widget.SubagentStatusWidget(tui, ctheme, dir3, "me");
	const colorLines = foot3c.render(200);
	check("cancelled cross is faded grey", colorLines.some((line) => line.includes("<dim>✗") && line.includes("cx")), JSON.stringify(colorLines));
	check("failed cross stays red", colorLines.some((line) => line.includes("<error>✗") && line.includes("fx")), JSON.stringify(colorLines));
	foot3c.dispose();
	// Idle is a parked worker: the working glyph in faded grey, never the
	// half-moon, never amber.
	registry.saveRecord(dir3, rec("ix", "me", "idle", 1));
	const foot3d = new widget.SubagentStatusWidget(tui, ctheme, dir3, "me");
	const idleLines = foot3d.render(200);
	check("idle row wears the working glyph", idleLines.some((line) => line.includes("●") && line.includes("ix")), JSON.stringify(idleLines));
	check("idle row is faded grey", idleLines.some((line) => line.includes("<dim>●") && line.includes("ix")), JSON.stringify(idleLines));
	check("idle row wears no half-moon", !idleLines.some((line) => line.includes("◐")), JSON.stringify(idleLines));
	foot3d.dispose();
	// Terminal progress (OSC 9;4 tab-bar spinner): the widget owns the
	// indicator exactly while Pi does not — Pi drives it across its own
	// turn (turn_start→agent_end) and goes quiet on agent_end even with
	// subagents still busy. Edge-triggered: no repeats, never clearing Pi's.
	const progress = await jiti.import(path.join(HERE, "progress.ts"));
	const emitted = [];
	const term = { setProgress: (active) => emitted.push(active) };
	let shown = true;
	const syncState = progress.newProgressSyncState();
	const drive = (opts) => progress.syncTerminalProgress(syncState, term, { showProgress: shown, ...opts });
	drive({ mainDriving: false, busy: false });
	check("idle session stays silent", emitted.length === 0, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: true });
	check("busy subtree asserts progress", emitted.length === 1 && emitted[0] === true, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: true });
	check("repeat busy does not re-emit", emitted.length === 1, JSON.stringify(emitted));
	drive({ mainDriving: true, busy: true });
	check("main turn yields silently", emitted.length === 1, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: true });
	check("busy after the turn re-asserts", emitted.length === 2 && emitted[1] === true, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: false });
	check("drained subtree clears progress", emitted.length === 3 && emitted[2] === false, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: false });
	check("repeat idle does not re-emit", emitted.length === 3, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: true });
	shown = false;
	drive({ mainDriving: false, busy: true });
	check("disabling the setting clears our assertion", emitted.length === 5 && emitted[4] === false, JSON.stringify(emitted));
	drive({ mainDriving: false, busy: true });
	check("disabled setting stays silent", emitted.length === 5, JSON.stringify(emitted));
	shown = true;
	check("running descendant reads busy", progress.subtreeBusy(dir2, "me") === true, JSON.stringify(dir2));
	check("drained tree reads idle", progress.subtreeBusy(dir, "me") === false, JSON.stringify(dir));
	const src = (driving) => ({ showTerminalProgress: () => true, isMainDriving: () => driving });
	const pcalls = [];
	const foot4 = new widget.SubagentStatusWidget({ requestRender() {}, terminal: { setProgress: (a) => pcalls.push(a) } }, theme, dir2, "me", {}, src(false));
	check("widget clears stale then asserts a busy subtree", JSON.stringify(pcalls) === JSON.stringify([false, true]), JSON.stringify(pcalls));
	foot4.dispose();
	check("widget dispose clears its assertion", JSON.stringify(pcalls) === JSON.stringify([false, true, false]), JSON.stringify(pcalls));
	const qcalls = [];
	const foot5 = new widget.SubagentStatusWidget({ requestRender() {}, terminal: { setProgress: (a) => qcalls.push(a) } }, theme, dir, "me", {}, src(false));
	check("widget construct clears stale progress", JSON.stringify(qcalls) === JSON.stringify([false]), JSON.stringify(qcalls));
	foot5.dispose();
	check("idle construct leaves nothing asserted", qcalls.length === 1, JSON.stringify(qcalls));
	const ycalls = [];
	const foot6 = new widget.SubagentStatusWidget({ requestRender() {}, terminal: { setProgress: (a) => ycalls.push(a) } }, theme, dir2, "me", {}, src(true));
	foot6.invalidate();
	check("widget yields while the main session drives", JSON.stringify(ycalls) === JSON.stringify([false]), JSON.stringify(ycalls));
	foot6.dispose();
	check("yielding widget holds nothing to clear", ycalls.length === 1, JSON.stringify(ycalls));
	// Event-driven progress: pokeProgress syncs the tab spinner the moment a
	// record transition lands, without waiting for the 2s tree tick and
	// without rebuilding rows (OSC writes bypass TUI rendering entirely).
	const ecalls = [];
	const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
	registry.saveRecord(dir4, { ...mkRec("live", "2026-06-01T00:00:00.000Z"), parentRunId: "me" });
	const foot7 = new widget.SubagentStatusWidget({ requestRender() {}, terminal: { setProgress: (a) => ecalls.push(a) } }, theme, dir4, "me", {}, src(false));
	check("event widget asserts on construct", JSON.stringify(ecalls) === JSON.stringify([false, true]), JSON.stringify(ecalls));
	const liverow = registry.readRecords(dir4).find((r) => r.runId === "live");
	registry.saveRecord(dir4, { ...liverow, status: "completed", updatedAt: new Date().toISOString() });
	foot7.pokeProgress();
	check("poke clears without invalidate", JSON.stringify(ecalls) === JSON.stringify([false, true, false]), JSON.stringify(ecalls));
	check("poke rebuilds no rows", foot7.render(200).some((line) => line.includes("live")), JSON.stringify(foot7.render(200)));
	foot7.dispose();
	check("poked widget holds nothing to clear", ecalls.length === 3, JSON.stringify(ecalls));
	// One shared cache lookup per refresh: progress and rows derive from the
	// same snapshot, and a disabled or already-known progress state skips the
	// subtree scan entirely.
	{
		const dirHits = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
		registry.saveRecord(dirHits, mkRec("hit-child", "2026-06-01T00:00:00.000Z"));
		const generationPath = path.join(dirHits, "subagents", "runs", ".cache-generation");
		const progressOn = new widget.SubagentStatusWidget({ requestRender() {} }, theme, dirHits, "me", {}, src(false));
		countGenerationReadsFor = generationPath;
		generationReadCount = 0;
		try {
			progressOn.invalidate();
		} finally {
			countGenerationReadsFor = null;
		}
		// One record-cache lookup plus the dismissal cache's own generation check.
		check("widget refresh reads shared records once", generationReadCount === 2, `reads=${generationReadCount}`);
		countGenerationReadsFor = generationPath;
		generationReadCount = 0;
		try {
			progressOn.pokeProgress(true);
		} finally {
			countGenerationReadsFor = null;
		}
		check("known-busy progress poke skips the record cache", generationReadCount === 0, `reads=${generationReadCount}`);
		progressOn.dispose();
		const progressOff = new widget.SubagentStatusWidget({ requestRender() {} }, theme, dirHits, "me", {}, {
			showTerminalProgress: () => false,
			isMainDriving: () => false,
		});
		countGenerationReadsFor = generationPath;
		generationReadCount = 0;
		try {
			progressOff.invalidate();
		} finally {
			countGenerationReadsFor = null;
		}
		check("disabled progress refresh still reads shared records once", generationReadCount === 2, `reads=${generationReadCount}`);
		countGenerationReadsFor = generationPath;
		generationReadCount = 0;
		try {
			progressOff.pokeProgress();
		} finally {
			countGenerationReadsFor = null;
		}
		check("disabled progress poke does not touch records", generationReadCount === 0, `reads=${generationReadCount}`);
		progressOff.dispose();
	}
	// Footer shows model:thinking compactly and right-aligns the time each
	// subagent has been active: live rows tick from now, terminal rows freeze
	// at finishedAt.
	{
		const dirT = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
		const base = Date.now();
		registry.saveRecord(dirT, {
			...rec("running-one", "me", "thinking", 1, new Date(base - 65_000).toISOString()),
			model: "prov/deepseek-v4.1-flash", thinking: "max",
		});
		registry.saveRecord(dirT, {
			...rec("done-one", "me", "completed", 1, new Date(base - 125_000).toISOString()),
			model: "prov/deepseek-v4.1-flash", thinking: "max",
			finishedAt: new Date(base - 5_000).toISOString(),
			updatedAt: new Date(base - 5_000).toISOString(),
		});
		const footT = new widget.SubagentStatusWidget(tui, theme, dirT, "me");
		const linesT = footT.render(80);
		const runningLine = linesT.find((line) => line.includes("running-one")) ?? "";
		const doneLine = linesT.find((line) => line.includes("done-one")) ?? "";
		check("footer renders model:thinking compactly",
			runningLine.includes("deepseek-v4.1-flash:max") && !runningLine.includes(" · max"),
			JSON.stringify(runningLine));
		check("running subagent shows elapsed time at right edge",
			runningLine.length === 80 && runningLine.endsWith("1m5s"),
			JSON.stringify(runningLine));
		check("finished subagent freezes active duration",
			doneLine.length === 80 && doneLine.endsWith("2m0s"),
			JSON.stringify(doneLine));
		const narrow = footT.render(20);
		const plain = (line) => line.replace(/\x1b\[[0-9;]*m/g, "");
		check("narrow footer keeps right-aligned time within width",
			narrow.every((line) => [...plain(line)].length === 20) &&
				narrow.some((line) => plain(line).endsWith("1m5s")) &&
				narrow.some((line) => plain(line).endsWith("2m0s")),
			JSON.stringify(narrow));
		footT.dispose();
	}
	const dismissed = registry.readRecords(dir).find((r) => r.runId === "bot");
	registry.markFooterDismissed(dir, dismissed, "me", "dismissal-key");
	check("dismissal sidecar persists the key",
		registry.listFooterDismissed(dir, "me").includes("dismissal-key"),
		JSON.stringify(registry.listFooterDismissed(dir, "me")));
	// Dismissal cache must not trust directory mtime (coarse filesystems reuse
	// stamps); a fresh sidecar hides a row even when the dir mtime is unchanged.
	const dir5 = fs.mkdtempSync(path.join(os.tmpdir(), "widget-"));
	registry.saveRecord(dir5, rec("target", "me", "completed", 1));
	const pinnedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
	fs.utimesSync(registry.registryDir(dir5), pinnedTime, pinnedTime);
	const foot8 = new widget.SubagentStatusWidget({ requestRender() {} }, theme, dir5, "me");
	check("fresh terminal row is visible before dismissal", foot8.render(200).some((line) => line.includes("target")), JSON.stringify(foot8.render(200)));
	const targetRec = registry.readRecords(dir5).find((r) => r.runId === "target");
	registry.markFooterDismissed(dir5, targetRec, "me", registry.executionResultKey(targetRec));
	fs.utimesSync(registry.registryDir(dir5), pinnedTime, pinnedTime);
	foot8.invalidate();
	check("dismissal hides a row even when the runs-dir mtime is unchanged", !foot8.render(200).some((line) => line.includes("target")), JSON.stringify(foot8.render(200)));
	foot8.dispose();

	console.log(failures === 0 ? "\nAll widget tests passed." : `\n${failures} widget test(s) failed.`);
	process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
	console.error(`FATAL - widget suite crashed: ${error?.stack || error}`);
	process.exit(1);
});
