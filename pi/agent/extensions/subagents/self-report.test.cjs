// Tests for self-reporting orphan completion (self-report.ts): a subagent
// whose parent already settled finalizes its own record at agent_before_settle
// and wakes its parent with the result. No dependencies, no API calls.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execSync } = require("node:child_process");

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
// Condition wait with a generous cap (never a fixed sleep).
async function until(predicate, timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	while (true) {
		if (await predicate()) return true;
		if (Date.now() >= deadline) return !!(await predicate());
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
async function waitRecord(registry, dir, runId, predicate, timeoutMs) {
	let row;
	const ok = await until(() => {
		row = registry.readRecords(dir).find((r) => r.runId === runId);
		return !!(row && predicate(row));
	}, timeoutMs);
	return ok ? row : row;
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
let counter = 0;
function makeRecord(overrides) {
	counter++;
	return {
		version: 1,
		runId: `run-${counter}`,
		parentRunId: "root",
		rootRunId: "root",
		sessionId: `session-${counter}`,
		name: `agent-${counter}`,
		task: "test task",
		cwd: "/tmp",
		model: "test/model",
		thinking: "off",
		depth: 1,
		maxDepth: 2,
		status: "running",
		usage: { ...usage },
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		...overrides,
	};
}
function assistantMessage(text, msgUsage) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		...(msgUsage ? { usage: msgUsage } : {}),
	};
}

(async () => {
	const self = await jiti.import(path.join(HERE, "self-report.ts"));
	const registry = await jiti.import(path.join(HERE, "registry.ts"));

	// --- summarizeSettleEvent: outcome, final text, summed usage ---
	const doneEvent = {
		outcome: "completed",
		context: {
			pendingMessages: [],
			contextMessages: [
				{ role: "user", content: [{ type: "text", text: "do it" }] },
				assistantMessage("first", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } }),
				assistantMessage("final answer", { input: 20, output: 10, cacheRead: 2, cacheWrite: 1, totalTokens: 30, cost: { total: 0.002 } }),
			],
		},
	};
	const done = self.summarizeSettleEvent(doneEvent);
	check("completed outcome maps", done.status === "completed", done.status);
	check("final text is the last assistant message", done.finalText === "final answer", done.finalText);
	check("usage sums every assistant turn", done.usage.input === 30 && done.usage.output === 15 && done.usage.cacheRead === 2 && done.usage.totalTokens === 45, JSON.stringify(done.usage));
	check("cost sums object totals", Math.abs(done.usage.cost - 0.003) < 1e-12, String(done.usage.cost));
	check("aborted maps to cancelled", self.summarizeSettleEvent({ outcome: "aborted", context: { contextMessages: [] } }).status === "cancelled");
	check("error maps to failed", self.summarizeSettleEvent({ outcome: "error", context: { contextMessages: [] } }).status === "failed");
	check("missing text falls back", self.summarizeSettleEvent({ outcome: "completed", context: { contextMessages: [{ role: "user", content: [] }] } }).finalText === "(no output)");
	check("malformed event survives", self.summarizeSettleEvent({}).status === "completed" && self.summarizeSettleEvent({}).usage.input === 0);
	const badUsage = self.summarizeSettleEvent({
		outcome: "completed",
		context: { contextMessages: [assistantMessage("bad", { input: -5, output: NaN, cacheRead: Infinity, cacheWrite: -1, totalTokens: "x", cost: -2 })] },
	});
	check("negative or nonfinite usage is ignored", Object.values(badUsage.usage).every((value) => value === 0), JSON.stringify(badUsage.usage));

	// --- finalizeOwnRun: upsert own completion, keep pid for liveness ---
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "self-report-"));
	registry.saveRecord(dir, makeRecord({ runId: "g1", parentRunId: "p1", status: "running", pid: 123456 }));
	const written = self.finalizeOwnRun(dir, "g1", { status: "completed", finalText: "grand done", usage: { ...usage, input: 7 } });
	const g1 = registry.readRecords(dir).find((r) => r.runId === "g1");
	check("finalize writes completion", written === "written" && g1?.status === "completed" && g1?.latestText === "grand done" && g1?.usage.input === 7,
		JSON.stringify({ written, status: g1?.status, text: g1?.latestText }));
	check("finalize keeps the exiting pid for lingering detection", g1?.pid === 123456, String(g1?.pid));
	check("finalize stamps finish", typeof g1?.finishedAt === "string", g1?.finishedAt);
	registry.saveRecord(dir, makeRecord({ runId: "done1", parentRunId: "p1", status: "completed", latestText: "old" }));
	check("finalize overwrites with the latest settle", self.finalizeOwnRun(dir, "done1", { status: "completed", finalText: "newer", usage: { ...usage } }) === "written"
		&& registry.readRecords(dir).find((r) => r.runId === "done1")?.latestText === "newer");
	check("finalize missing is missing", self.finalizeOwnRun(dir, "nope", { status: "completed", finalText: "x", usage: { ...usage } }) === "missing");

	// --- shouldSkipOwnerWrite: stale monitors must not clobber self-reports ---
	const mem = makeRecord({ runId: "w1", status: "thinking", updatedAt: "2026-01-01T00:00:00.000Z" });
	check("owner proceeds on untouched record", self.shouldSkipOwnerWrite({ ...mem }, mem) === false);
	check("owner proceeds on own terminal settle", self.shouldSkipOwnerWrite({ ...mem, status: "completed" }, mem) === false);
	check("owner skips foreign write", self.shouldSkipOwnerWrite({ ...mem, updatedAt: "2026-03-01T00:00:00.000Z" }, mem) === true);

	// --- maybeWakeParent: resurrect a settled parent, leave live ones alone ---
	const wakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "self-wake-"));
	registry.saveRecord(wakeDir, makeRecord({ runId: "wp", parentRunId: "root", name: "wake-parent", status: "completed", latestText: "parent done" }));
	registry.saveRecord(wakeDir, makeRecord({ runId: "wg", parentRunId: "wp", name: "wake-grand", status: "completed", latestText: "grand done" }));
	const spawn = await jiti.import(path.join(HERE, "spawn-agent.ts"));
	process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
	const wakeCtx = () => ({
		agentDir: wakeDir,
		parentRunId: "root",
		rootRunId: "root",
		currentDepth: 2,
		settings: { maxDepth: 2, maxConcurrency: -1 },
		parentModel: "fake/parent",
		parentThinking: "off",
		parentTools: ["read"],
		scopedModels: [],
		parentCwd: fs.realpathSync(os.tmpdir()),
		projectTrusted: false,
		signal: new AbortController().signal,
	});
	const woken = await self.maybeWakeParent({ agentDir: wakeDir, ownRunId: "wg", canLaunch: () => true, buildContext: wakeCtx });
	check("settled parent wakes", woken === "resumed", woken);
	const wokenRecord = await waitRecord(registry, wakeDir, "wp", (r) => r.status === "completed" && (r.latestText ?? "").includes("fake done"));
	check("woken parent runs its notification turn", wokenRecord?.status === "completed" && (wokenRecord?.latestText ?? "").includes("fake done"),
		JSON.stringify({ status: wokenRecord?.status, text: wokenRecord?.latestText }));
	check("wake keeps the original parent", wokenRecord?.parentRunId === "root", wokenRecord?.parentRunId);
	registry.saveRecord(wakeDir, makeRecord({ runId: "livep", parentRunId: "root", status: "running" }));
	registry.saveRecord(wakeDir, makeRecord({ runId: "liveg", parentRunId: "livep", status: "completed" }));
	check("live parent never wakes", (await self.maybeWakeParent({ agentDir: wakeDir, ownRunId: "liveg", canLaunch: () => true, buildContext: wakeCtx })) === "parent-live");
	// A settled-but-lingering parent owns its turn: the owner path delivers,
	// so waking it too would run two writers on one session (live duplicate).
	registry.saveRecord(wakeDir, makeRecord({ runId: "lingerp", parentRunId: "root", status: "completed", pid: process.pid }));
	registry.saveRecord(wakeDir, makeRecord({ runId: "lingerg", parentRunId: "lingerp", status: "completed" }));
	let resumeAttempted = false;
	const lingerResult = await self.maybeWakeParent({
		agentDir: wakeDir, ownRunId: "lingerg", canLaunch: () => true,
		buildContext: () => { resumeAttempted = true; return wakeCtx(); },
	});
	check("settled-but-lingering parent never wakes", lingerResult === "parent-live" && resumeAttempted === false, lingerResult);
	check("missing own skips", (await self.maybeWakeParent({ agentDir: wakeDir, ownRunId: "orphan-g", canLaunch: () => true, buildContext: wakeCtx })) === "missing");
	registry.saveRecord(wakeDir, makeRecord({ runId: "nop-g", parentRunId: "ghost", status: "completed" }));
	check("missing parent skips", (await self.maybeWakeParent({ agentDir: wakeDir, ownRunId: "nop-g", canLaunch: () => true, buildContext: wakeCtx })) === "no-parent");
	registry.saveRecord(wakeDir, makeRecord({ runId: "fullp", parentRunId: "root", status: "completed" }));
	registry.saveRecord(wakeDir, makeRecord({ runId: "fullg", parentRunId: "fullp", status: "completed" }));
	check("full gate skips the wake", (await self.maybeWakeParent({ agentDir: wakeDir, ownRunId: "fullg", canLaunch: () => false, buildContext: wakeCtx })) === "gate-full"
		&& registry.readRecords(wakeDir).find((r) => r.runId === "fullp")?.status === "completed");
	// A failed parent cannot receive: wake forwards to the nearest healthy ancestor.
	registry.saveRecord(wakeDir, makeRecord({ runId: "gp", parentRunId: "root", name: "grandparent", status: "completed", latestText: "gp done" }));
	registry.saveRecord(wakeDir, makeRecord({ runId: "fp", parentRunId: "gp", name: "failed-parent", status: "failed", error: "boom" }));
	registry.saveRecord(wakeDir, makeRecord({ runId: "fg", parentRunId: "fp", name: "failed-grandchild", status: "completed", latestText: "fg done" }));
	const forwardedWake = await self.maybeWakeParent({ agentDir: wakeDir, ownRunId: "fg", canLaunch: () => true, buildContext: wakeCtx });
	check("failed parent wake forwards upward", forwardedWake === "resumed", forwardedWake);
	const gpRecord = await waitRecord(registry, wakeDir, "gp", (r) => r.status === "completed" && (r.latestText ?? "").includes("fake done"));
	check("forwarded wake runs the grandparent", gpRecord?.latestText?.includes("fake done"), gpRecord && gpRecord.latestText);
	check("failed parent is never resumed", registry.readRecords(wakeDir).find((r) => r.runId === "fp")?.status === "failed");
	delete process.env.PI_SUBAGENT_COMMAND;

	console.log(failures === 0 ? "\nAll self-report tests passed." : `\n${failures} self-report test(s) failed.`);
	process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
	console.error(`HARNESS ERROR: ${error && error.stack ? error.stack : error}`);
	process.exit(1);
});
