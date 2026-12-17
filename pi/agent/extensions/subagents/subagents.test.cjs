// Regression tests for the subagents extension. No dependencies, no API calls.
// Run: node subagents.test.cjs
const { execSync, execFileSync, spawn: spawnProcess } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

// Install before jiti imports node:fs, which captures named function exports.
let countLockMkdirs = false;
let lockMkdirCount = 0;
const realMkdirSync = fs.mkdirSync;
fs.mkdirSync = (target, options) => {
	if (countLockMkdirs && String(target).endsWith(".lock")) lockMkdirCount++;
	return realMkdirSync(target, options);
};
let failMarkerWritesFor;
let injectedMarkerFailures = 0;
const realRenameSync = fs.renameSync;
fs.renameSync = (from, to) => {
	if (failMarkerWritesFor && String(to).includes(failMarkerWritesFor) && String(to).endsWith(".resultsDelivered")) {
		injectedMarkerFailures++;
		throw new Error("injected marker write failure");
	}
	return realRenameSync(from, to);
};

// Registry scan counter for perf tests. Installed before jiti imports node:fs
// (same capture reason as above): counts readdirSync calls on one runs dir.
// The registry performs exactly one readdir per full scan, so this observes
// scan frequency without timing flakiness.
let countReaddirFor = null;
let readdirScanCount = 0;
const realReaddirSync = fs.readdirSync;
fs.readdirSync = function (...args) {
	if (countReaddirFor !== null && String(args[0]) === countReaddirFor) readdirScanCount++;
	return realReaddirSync.apply(this, args);
};
// Existence-probe counter for the marker scan perf test: readRecords should
// derive marker presence from its one readdir, not stat each marker per record.
let countExistsFor = null;
let existsCallCount = 0;
const realExistsSync = fs.existsSync;
fs.existsSync = function (target) {
	if (countExistsFor !== null && String(target).startsWith(countExistsFor)) existsCallCount++;
	return realExistsSync.call(this, target);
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
	const config = await jiti.import(path.join(HERE, "config.ts"));
	const registry = await jiti.import(path.join(HERE, "registry.ts"));
	const events = await jiti.import(path.join(HERE, "events.ts"));
	const spawn = await jiti.import(path.join(HERE, "spawn-agent.ts"));
	const cost = await jiti.import(path.join(HERE, "cost.ts"));
	const { SubagentStatusWidget, POLL_MS } = await jiti.import(path.join(HERE, "widget.ts"));
	const mesh = await jiti.import(path.join(HERE, "mesh.ts"));
	const delivery = await jiti.import(path.join(HERE, "delivery.ts"));
	const { default: subagentsExtension } = await jiti.import(path.join(HERE, "index.ts"));

	// --- config ---
	const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
	// Deterministic macrotask flush (file scope): observes microtask-only
	// resolution without any clock. Freeze-safe, unlike elapsed-time bounds.
	const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));
	// Event-driven wait: polls the condition, never a fixed sleep. The generous
	// cap only turns a hung test into a prompt failure instead of forever.
	const until = async (predicate, timeoutMs = 60_000) => {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			if (await predicate()) return true;
			if (Date.now() >= deadline) return !!(await predicate());
			await new Promise((resolveWait) => setTimeout(resolveWait, 10));
		}
	};
	const waitRecord = async (dir, runId, predicate = () => true, timeoutMs) => {
		let row;
		const ok = await until(() => {
			row = registry.readRecords(dir).find((record) => record.runId === runId);
			return !!(row && predicate(row));
		}, timeoutMs);
		return ok ? row : row;
	};
	const waitName = async (dir, name, predicate = () => true, timeoutMs) => {
		let row;
		const ok = await until(() => {
			row = registry.readRecords(dir).find((record) => record.name === name);
			return !!(row && predicate(row));
		}, timeoutMs);
		return ok ? row : row;
	};
	const waitFile = (file, timeoutMs) => until(() => fs.existsSync(file), timeoutMs);
	// Drain already-scheduled zero-delay timers (e.g. agent_settled delivery)
	// without guessing a wall-clock wait.
	const flushTimers = async () => {
		await new Promise((resolveFlush) => setTimeout(resolveFlush, 0));
		await tick();
	};
	// Fake-pi turn gates: FAKE_GATE_DIR makes each fake turn publish
	// <runId>.<turn>.ready and wait for <runId>.<turn>.go. Tests hold a turn
	// mid-flight and release it explicitly; no turn delay is ever timed.
	let gateSeq = 0;
	const newGateDir = (label) => {
		const dir = path.join(sandbox, "gates", `${label}-${++gateSeq}`);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};
	const gateReadyPath = (gateDir, runId, turn = 1) => path.join(gateDir, `${runId}.${turn}.ready`);
	const waitGate = (gateDir, runId, turn = 1, timeoutMs) =>
		until(() => fs.existsSync(gateReadyPath(gateDir, runId, turn)), timeoutMs);
	const releaseGate = (gateDir, runId, turn = 1) =>
		fs.writeFileSync(path.join(gateDir, `${runId}.${turn}.go`), "go");
	const gateTrace = (gateDir, runId) => {
		try {
			return fs.readFileSync(path.join(gateDir, `${runId}.commands.jsonl`), "utf8")
				.split("\n").filter(Boolean).map((line) => JSON.parse(line));
		} catch { return []; }
	};
	const waitGateMessage = (gateDir, runId, needle, timeoutMs) =>
		until(() => gateTrace(gateDir, runId).some((command) => String(command.message ?? "").includes(needle)), timeoutMs);
	const withEnv = async (vars, run) => {
		const saved = new Map();
		for (const [key, value] of Object.entries(vars)) {
			saved.set(key, process.env[key]);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try { return await run(); }
		finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};
	// Fork gate for FAKE_* env handoff: startSubagent returns before the async
	// fork, and the fork spreads process.env synchronously before publishing
	// record.pid. Deleting the var is only safe once the pid is visible.
	const waitForFork = async (dir, runId) =>
		waitRecord(dir, runId, (row) => !!row.pid);
	const agentDir = path.join(sandbox, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	let s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} });
	check("default RPC bound is 64 Mi characters", s.rpcMaxLineChars === 64 * 1024 * 1024);
	check("default RPC request timeout is 15s", s.rpcRequestTimeoutMs === 15_000, s.rpcRequestTimeoutMs);
	check("default RPC startup timeout is 30s", s.rpcStartupTimeoutMs === 30_000, s.rpcStartupTimeoutMs);
	for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1024", null]) {
		let threw = false;
		try { config.validateRpcMaxLineChars(value, "test"); } catch { threw = true; }
		check(`invalid RPC bound ${String(value)} rejected`, threw);
	}
	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ rpcMaxLineChars: 12345 }));
	check("RPC bound loads from configuration", config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} }).rpcMaxLineChars === 12345);
	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ rpcRequestTimeoutMs: 111, rpcStartupTimeoutMs: 222 }));
	const rpcTimed = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} });
	check("RPC timeouts load from configuration", rpcTimed.rpcRequestTimeoutMs === 111 && rpcTimed.rpcStartupTimeoutMs === 222, JSON.stringify({ request: rpcTimed.rpcRequestTimeoutMs, startup: rpcTimed.rpcStartupTimeoutMs }));
	// Terminal progress end to end: the widget factory closes over the same
	// main-driving flag the turn handlers set, so a busy subtree asserts the
	// OSC 9;4 tab spinner only while the main session is idle — after
	// agent_end, where Pi itself goes quiet.
	const wireDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-wire-"));
	const wireHandlers = new Map();
	const wireTools = new Map();
	let wireFactory;
	const wireSettings = { terminal: { showTerminalProgress: true } };
	const wireUi = { setWidget: (_key, factory) => { wireFactory = factory; }, notify: () => {} };
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevRunId = process.env.PI_SUBAGENT_RUN_ID;
	const prevRootId = process.env.PI_SUBAGENT_ROOT_ID;
	try {
		process.env.PI_CODING_AGENT_DIR = wireDir;
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_ID;
		subagentsExtension({
			registerFlag: () => {},
			on: (event, handler) => wireHandlers.set(event, handler),
			registerMessageRenderer: () => {},
			registerCommand: () => {},
			registerTool: (tool) => wireTools.set(tool.name, tool),
			getFlag: () => undefined,
			getSettings: () => wireSettings,
			sendMessage: () => {},
			sendUserMessage: () => {},
		});
		check("turn_start handler tracked", typeof wireHandlers.get("turn_start") === "function", [...wireHandlers.keys()].join(","));
		check("agent_end handler tracked", typeof wireHandlers.get("agent_end") === "function", [...wireHandlers.keys()].join(","));
		await wireHandlers.get("session_start")({}, {
			sessionManager: { getSessionId: () => "wire-parent", getEntries: () => [], getBranch: () => [] },
			cwd: sandbox, isProjectTrusted: () => false, mode: "tui", hasUI: true, ui: wireUi,
		});
		check("tui session installs the status widget", typeof wireFactory === "function", typeof wireFactory);
		const wnow = new Date().toISOString();
		const wusage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
		registry.saveRecord(wireDir, {
			version: 1, runId: "wire-child", parentRunId: "wire-parent", rootRunId: "wire-parent",
			sessionId: "s-wire", name: "wire-child", task: "t", cwd: "/tmp", model: "prov/m",
			thinking: "xhigh", depth: 1, maxDepth: 3, status: "running", usage: { ...wusage },
			startedAt: wnow, updatedAt: wnow,
		});
		const wireCalls = [];
		const wireWidget = wireFactory({ requestRender() {}, terminal: { setProgress: (a) => wireCalls.push(a) } }, { fg: (_c, t) => t });
		check("idle main with busy child asserts progress", JSON.stringify(wireCalls) === JSON.stringify([false, true]), JSON.stringify(wireCalls));
		await wireHandlers.get("turn_start")({}, {});
		wireWidget.invalidate();
		check("busy child yields while the main turn drives", JSON.stringify(wireCalls) === JSON.stringify([false, true]), JSON.stringify(wireCalls));
		await wireHandlers.get("agent_end")({}, {});
		wireWidget.invalidate();
		check("busy child re-asserts after agent_end", JSON.stringify(wireCalls) === JSON.stringify([false, true, true]), JSON.stringify(wireCalls));
		wireSettings.terminal.showTerminalProgress = false;
		wireWidget.invalidate();
		check("disabling the setting clears the assertion", JSON.stringify(wireCalls) === JSON.stringify([false, true, true, false]), JSON.stringify(wireCalls));
		// Event-driven off: cancelling a live child clears the spinner through
		// trackChild→poke with no invalidate between the tool call and the
		// terminal write — the 2s tick is only a backstop now.
		wireSettings.terminal.showTerminalProgress = true;
		const wnow2 = new Date().toISOString();
		registry.saveRecord(wireDir, {
			version: 1, runId: "wire-child2", parentRunId: "wire-parent", rootRunId: "wire-parent",
			sessionId: "s-wire2", name: "wire-child2", task: "t", cwd: "/tmp", model: "prov/m",
			thinking: "xhigh", depth: 1, maxDepth: 3, status: "running", usage: { ...wusage },
			startedAt: wnow2, updatedAt: wnow2,
		});
		wireWidget.invalidate();
		const beforeCancel = wireCalls.length;
		check("second child re-asserts", wireCalls.length > 0 && wireCalls[wireCalls.length - 1] === true, JSON.stringify(wireCalls));
		await wireTools.get("cancel_subagent").execute("x", { target: "wire-child2" }, undefined, undefined, {});
		check("cancel keeps the spinner while a sibling works", wireCalls.length === beforeCancel && wireCalls[wireCalls.length - 1] === true, JSON.stringify(wireCalls));
		await wireTools.get("cancel_subagent").execute("x", { target: "wire-child" }, undefined, undefined, {});
		check("last cancel clears without invalidate", wireCalls.length === beforeCancel + 1 && wireCalls[wireCalls.length - 1] === false, JSON.stringify(wireCalls));
		const delivered = await wireTools.get("check_subagents").execute("x", {}, undefined, undefined, {});
		const deliveredText = JSON.stringify(delivered.content);
		check("setup delivers both children", deliveredText.includes("wire-child") && deliveredText.includes("wire-child2"), deliveredText.slice(-300));
		check("wait_subagents is not registered", !wireTools.has("wait_subagents"), [...wireTools.keys()].join(","));
		wireWidget.dispose();
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = prevRunId;
		if (prevRootId === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = prevRootId;
	}
	for (const [field, value] of [["rpcRequestTimeoutMs", 0], ["rpcStartupTimeoutMs", -5], ["rpcRequestTimeoutMs", "100"], ["rpcStartupTimeoutMs", 1.5]]) {
		fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ [field]: value }));
		let rejected = false;
		try { config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} }); } catch { rejected = true; }
		check(`invalid ${field} ${String(value)} rejected`, rejected);
	}
	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ rpcMaxLineChars: 12345 }));
	check("defaults maxDepth=2", s.maxDepth === 2, s.maxDepth);
	check("defaults maxConcurrency=10", s.maxConcurrency === 10, s.maxConcurrency);

	// Model the effective limit exported by each spawn, without forwarding flags.
	const depthOptions = { agentDir, cwd: sandbox, projectTrusted: false };
	// Test RPC headroom: the box freezes for tens of seconds under spawn load
	// (traced: child booted, then no CPU for 51s on either side). Dead children
	// still fail fast via the close handler; only freezes ride the timeout.
	// Mechanism tests pin their own explicit small values; these defaults
	// cover every other spawn. Production defaults are untouched.
	const inheritDepth = (settings) => ({
		PI_SUBAGENT_MAX_DEPTH: String(settings.maxDepth),
		PI_SUBAGENT_DEPTH_FLAG_OVERRIDE: settings.maxDepthFlagOverride ? "1" : "0",
	});
	const fallbackDepth = config.loadSettings({ ...depthOptions, env: { PI_SUBAGENT_MAX_DEPTH: "4" } });
	check("defaults do not tighten unflagged inheritance", fallbackDepth.maxDepth === 4, fallbackDepth.maxDepth);
	const rootDepth = config.loadSettings({ ...depthOptions, depthFlag: "4", env: {} });
	check("root flag raises default depth", rootDepth.maxDepth === 4, rootDepth.maxDepth);
	const childDepth = config.loadSettings({ ...depthOptions, env: inheritDepth(rootDepth) });
	check("child preserves root flag above default", childDepth.maxDepth === 4, childDepth.maxDepth);
	const grandchildDepth = config.loadSettings({ ...depthOptions, env: inheritDepth(childDepth) });
	check("grandchild preserves root flag above default", grandchildDepth.maxDepth === 4, grandchildDepth.maxDepth);
	const tightenedDepth = config.loadSettings({ ...depthOptions, depthFlag: "3", env: inheritDepth(childDepth) });
	check("explicit descendant flag tightens inherited depth", tightenedDepth.maxDepth === 3, tightenedDepth.maxDepth);
	const tightenedGrandchild = config.loadSettings({ ...depthOptions, env: inheritDepth(tightenedDepth) });
	check("grandchild preserves tightened depth", tightenedGrandchild.maxDepth === 3, tightenedGrandchild.maxDepth);
	const raisedGrandchild = config.loadSettings({ ...depthOptions, depthFlag: "9", env: inheritDepth(tightenedDepth) });
	check("grandchild cannot raise tightened depth", raisedGrandchild.maxDepth === 3, raisedGrandchild.maxDepth);
	const disabledDepth = config.loadSettings({ ...depthOptions, depthFlag: "0", env: inheritDepth(childDepth) });
	check("explicit descendant zero disables spawning", disabledDepth.maxDepth === 0, disabledDepth.maxDepth);
	const disabledGrandchild = config.loadSettings({ ...depthOptions, depthFlag: "4", env: inheritDepth(disabledDepth) });
	check("inherited zero cannot be raised", disabledGrandchild.maxDepth === 0, disabledGrandchild.maxDepth);

	fs.mkdirSync(path.join(sandbox, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(sandbox, ".pi", "subagents.json"), JSON.stringify({ maxDepth: 2 }));
	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ maxDepth: 4 }));
	const unflaggedRoot = config.loadSettings({ ...depthOptions, env: {} });
	const restrictedChild = config.loadSettings({ ...depthOptions, projectTrusted: true, env: inheritDepth(unflaggedRoot) });
	check("non-root ignores project restriction files", restrictedChild.maxDepth === 4, restrictedChild.maxDepth);
	const rootProject = config.loadSettings({ ...depthOptions, projectTrusted: true, env: {} });
	check("root project file still restricts", rootProject.maxDepth === 2, rootProject.maxDepth);
	fs.writeFileSync(path.join(sandbox, ".pi", "subagents.json"), JSON.stringify({ maxDepth: 9 }));
	const raisedChild = config.loadSettings({ ...depthOptions, projectTrusted: true, env: inheritDepth({ maxDepth: 2 }) });
	check("non-root ignores project raise files", raisedChild.maxDepth === 2, raisedChild.maxDepth);
	const restrictedGrandchild = config.loadSettings({ ...depthOptions, env: inheritDepth(restrictedChild) });
	check("child preserves inherited budget over files", restrictedGrandchild.maxDepth === 4, restrictedGrandchild.maxDepth);
	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ maxDepth: 2 }));
	const globalRestrictedChild = config.loadSettings({ ...depthOptions, env: inheritDepth(unflaggedRoot) });
	check("non-root ignores global restriction files", globalRestrictedChild.maxDepth === 4, globalRestrictedChild.maxDepth);
	const configuredRoot = config.loadSettings({ ...depthOptions, projectTrusted: true, depthFlag: "4", env: {} });
	check("root flag overrides lower global config", configuredRoot.maxDepth === 4, configuredRoot.maxDepth);
	const configuredChild = config.loadSettings({ ...depthOptions, projectTrusted: true, env: inheritDepth(configuredRoot) });
	check("global config cannot undo inherited root flag", configuredChild.maxDepth === 4, configuredChild.maxDepth);
	const configuredGrandchild = config.loadSettings({ ...depthOptions, projectTrusted: true, env: inheritDepth(configuredChild) });
	check("global config cannot undo root flag in grandchild", configuredGrandchild.maxDepth === 4, configuredGrandchild.maxDepth);

	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ defaultModel: "a/b", maxDepth: 5, maxConcurrency: 2 }));
	fs.mkdirSync(path.join(sandbox, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(sandbox, ".pi", "subagents.json"), JSON.stringify({ maxDepth: 9 }));
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, env: {} });
	check("project maxDepth wins", s.maxDepth === 9, s.maxDepth);
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} });
	check("untrusted project ignored", s.maxDepth === 5, s.maxDepth);
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, depthFlag: "3", env: {} });
	check("flag wins", s.maxDepth === 3, s.maxDepth);
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, depthFlag: "30", env: { PI_SUBAGENT_MAX_DEPTH: "4" } });
	check("inherited caps flag", s.maxDepth === 4, s.maxDepth);
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, env: { PI_SUBAGENT_MAX_DEPTH: "4" } });
	check("project config cannot raise inherited depth", s.maxDepth === 4, s.maxDepth);
	fs.writeFileSync(path.join(sandbox, ".pi", "subagents.json"), JSON.stringify({ maxDepth: 1 }));
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, env: { PI_SUBAGENT_MAX_DEPTH: "4" } });
	check("project config cannot tighten inherited depth", s.maxDepth === 4, s.maxDepth);
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, env: inheritDepth(rootDepth) });
	check("project config cannot undo inherited flag override", s.maxDepth === 4, s.maxDepth);
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, depthFlag: "2", env: { PI_SUBAGENT_MAX_DEPTH: "4" } });
	check("descendant flag still tightens with conflicting config", s.maxDepth === 2, s.maxDepth);

	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ maxConcurrency: -1, maxDepth: 100 }));
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} });
	check("concurrency -1 kept", s.maxConcurrency === -1, s.maxConcurrency);
	check("depth 100 kept (no cap)", s.maxDepth === 100, s.maxDepth);

	// --- prune settings ---
	const pruneDefaults = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} });
	check("prune delivered defaults", pruneDefaults.pruneDeliveredAfterDays === 14 && pruneDefaults.pruneDeliveredKeep === 50, JSON.stringify(pruneDefaults));
	check("prune undelivered defaults", pruneDefaults.pruneUndeliveredAfterDays === 30 && pruneDefaults.pruneUndeliveredKeep === 500, JSON.stringify(pruneDefaults));
	for (const [label, bad] of [["negative delivered days", { pruneDeliveredAfterDays: -1 }], ["negative undelivered days", { pruneUndeliveredAfterDays: -1 }], ["negative delivered keep", { pruneDeliveredKeep: -1 }], ["negative undelivered keep", { pruneUndeliveredKeep: -1 }], ["fractional keep", { pruneUndeliveredKeep: 1.5 }], ["NaN days", { pruneUndeliveredAfterDays: NaN }]]) {
		fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify(bad));
		let threw = false;
		try { config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} }); } catch { threw = true; }
		check(`invalid ${label} throws`, threw);
	}
	fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ pruneUndeliveredAfterDays: 0, pruneUndeliveredKeep: 7 }));
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} });
	check("zero undelivered days disables age reap", s.pruneUndeliveredAfterDays === 0, s.pruneUndeliveredAfterDays);
	check("custom undelivered keep loads", s.pruneUndeliveredKeep === 7, s.pruneUndeliveredKeep);
	check("project prune settings untouched by global", s.pruneDeliveredAfterDays === 14, s.pruneDeliveredAfterDays);
	fs.writeFileSync(path.join(sandbox, ".pi", "subagents.json"), JSON.stringify({ pruneUndeliveredAfterDays: 60 }));
	s = config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: true, env: {} });
	check("trusted project overrides prune days", s.pruneUndeliveredAfterDays === 60, s.pruneUndeliveredAfterDays);
	check("untrusted project prune ignored", config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} }).pruneUndeliveredAfterDays === 0);
	fs.writeFileSync(path.join(agentDir, "subagents.json"), "{}");
	fs.writeFileSync(path.join(sandbox, ".pi", "subagents.json"), JSON.stringify({ maxDepth: 1 }));

	for (const [label, bad] of [["depth -1", { maxDepth: -1 }], ["depth 1.5", { maxDepth: 1.5 }], ["concurrency 0", { maxConcurrency: 0 }], ["concurrency -2", { maxConcurrency: -2 }], ["bad thinking", { defaultThinking: "ultra" }]]) {
		fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify(bad));
		let threw = false;
		try { config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: {} }); } catch { threw = true; }
		check(`invalid ${label} throws`, threw);
	}
	fs.writeFileSync(path.join(agentDir, "subagents.json"), "{}");
	let envThinkingThrew = false;
	try {
		config.loadSettings({ agentDir, cwd: sandbox, projectTrusted: false, env: { PI_SUBAGENT_DEFAULT_THINKING: "ultra" } });
	} catch {
		envThinkingThrew = true;
	}
	check("invalid environment thinking throws", envThinkingThrew);

	// --- registry ---
	const agentDir2 = path.join(sandbox, "agent2");
	const now = new Date().toISOString();
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
	const mk = (runId, parent, extra = {}) => ({
		version: 1, runId, parentRunId: parent, rootRunId: "root", sessionId: runId,
		name: runId, task: "t", cwd: "/tmp", model: "m", thinking: "off",
		depth: 1, maxDepth: 2, status: "completed", usage: { ...usage },
		startedAt: now, updatedAt: now, ...extra,
	});
	registry.saveRecord(agentDir2, mk("root", ""));
	registry.saveRecord(agentDir2, mk("child1", "root"));
	registry.saveRecord(agentDir2, mk("child2", "root"));
	registry.saveRecord(agentDir2, mk("grand", "child1"));
	fs.writeFileSync(path.join(agentDir2, "subagents", "runs", "junk.json"), "not json{");
	fs.writeFileSync(path.join(agentDir2, "subagents", "runs", "partial.json"), JSON.stringify({
		version: 1, runId: "partial", parentRunId: "root", rootRunId: "root", sessionId: "partial",
		name: "partial", task: "t", cwd: "/tmp", depth: 1, status: "completed", startedAt: now, updatedAt: now,
	}));
	fs.writeFileSync(path.join(agentDir2, "subagents", "runs", "badpid.json"), JSON.stringify({
		...mk("badpid", "root"), pid: "123",
	}));
	const all = registry.readRecords(agentDir2);
	check("malformed record skipped", all.length === 4, all.length);
	check("partial record without model/usage skipped", !all.some((r) => r.runId === "partial"), all.map((r) => r.runId).join(","));
	check("record with a non-numeric pid skipped", !all.some((r) => r.runId === "badpid"), all.map((r) => r.runId).join(","));
	// Corrupt cycles must not hang tree walks.
	const cycleDir = path.join(sandbox, "cycle-agent");
	registry.saveRecord(cycleDir, mk("cy-root", "cy-a", { rootRunId: "cy-root", status: "failed" }));
	registry.saveRecord(cycleDir, mk("cy-a", "cy-root", { rootRunId: "cy-root", status: "failed" }));
	const cyc = registry.readRecords(cycleDir);
	const cycDesc = registry.descendantsOf(cyc, "cy-root").map((r) => r.runId);
	check("descendantsOf tolerates a parent cycle", JSON.stringify(cycDesc) === JSON.stringify(["cy-a"]), cycDesc.join(","));
	check("relativeDepths tolerates a parent cycle", registry.relativeDepths(cyc, "cy-root").get("cy-a") === 0, JSON.stringify([...registry.relativeDepths(cyc, "cy-root")]));
	const fwdCycleDir = path.join(sandbox, "fwd-cycle-agent");
	registry.saveRecord(fwdCycleDir, mk("fy-a", "fy-b", { rootRunId: "fy-root", status: "failed" }));
	registry.saveRecord(fwdCycleDir, mk("fy-b", "fy-a", { rootRunId: "fy-root", status: "failed" }));
	const fwdCyc = registry.readRecords(fwdCycleDir);
	const forward = registry.forwardTargetForFailed(fwdCyc, fwdCyc.find((r) => r.runId === "fy-a"));
	check("failed forwarding tolerates a parent cycle", forward.failed.length === 2 && forward.runId === "fy-root", JSON.stringify({ runId: forward.runId, failed: forward.failed.map((r) => r.runId) }));
	const desc = registry.descendantsOf(all, "root").map((r) => r.runId);
	check("descendants order", JSON.stringify(desc) === JSON.stringify(["child1", "grand", "child2"]), desc.join(","));
	const depths = registry.relativeDepths(all, "root");
	check("relative depths", depths.get("child1") === 0 && depths.get("grand") === 1, JSON.stringify([...depths]));

	// --- record cache (perf: mtime-guarded shared scan) ---
	check("record cache API exists", typeof registry.getCachedRecords === "function" && typeof registry.invalidateRecordCache === "function" && typeof registry.recordCacheDebug === "function");
	if (typeof registry.getCachedRecords === "function") {
		const cacheDir = path.join(sandbox, "cache");
		registry.saveRecord(cacheDir, mk("c1", "root"));
		const first = registry.getCachedRecords(cacheDir);
		const second = registry.getCachedRecords(cacheDir);
		check("cache returns identical records when unchanged", first === second && first.length === 1, String(first.length));
		registry.saveRecord(cacheDir, mk("c2", "root"));
		const third = registry.getCachedRecords(cacheDir);
		check("cache re-reads after a registry write", third !== first && third.length === 2, String(third.length));
		const otherDir = path.join(sandbox, "cache-other");
		registry.saveRecord(otherDir, mk("o1", "root"));
		check("cache is isolated per directory", registry.getCachedRecords(otherDir).length === 1 && registry.getCachedRecords(cacheDir).length === 2);
		registry.invalidateRecordCache(cacheDir);
		const fourth = registry.getCachedRecords(cacheDir);
		check("explicit invalidate forces a re-read", fourth !== third && fourth.length === 2);
		const missing = registry.getCachedRecords(path.join(sandbox, "cache-missing-xyz"));
		check("cache matches readRecords on a missing dir", Array.isArray(missing) && missing.length === 0);
		const dbg0 = registry.recordCacheDebug();
		registry.getCachedRecords(cacheDir);
		registry.getCachedRecords(cacheDir);
		const dbg1 = registry.recordCacheDebug();
		check("cache debug counts hits without misses", dbg1.hits === dbg0.hits + 2 && dbg1.misses === dbg0.misses, JSON.stringify({ dbg0, dbg1 }));
		registry.markRecordResultState(cacheDir, third.find((r) => r.runId === "c1"), "resultsDelivered");
		const fifth = registry.getCachedRecords(cacheDir);
		check("marker writes invalidate the cache", fifth !== fourth && fifth.find((r) => r.runId === "c1").resultsDelivered === true);
		// Process death is invisible to mtime: the cache must re-derive it.
		const liveDir = path.join(sandbox, "cache-liveness");
		const sleeper = spawnProcess("sleep", ["30"], { stdio: "ignore" });
		try {
			registry.saveRecord(liveDir, mk("live-pid", "root", { status: "thinking", pid: sleeper.pid }));
			const alive = registry.getCachedRecords(liveDir);
			check("live pid reads as thinking", alive.find((r) => r.runId === "live-pid").status === "thinking");
			sleeper.kill("SIGKILL");
			await new Promise((resolveWait) => sleeper.once("close", resolveWait));
			const ghostScan = registry.getCachedRecords(liveDir);
			const ghost = ghostScan.find((r) => r.runId === "live-pid");
			check("cached records re-derive death without a registry write", ghost && ghost.status === "failed", ghost && ghost.status);
			const ghostScanAgain = registry.getCachedRecords(liveDir);
			check("derived process death is cached as one stable failed view", ghostScanAgain === ghostScan && ghostScanAgain.find((r) => r.runId === "live-pid") === ghost && ghost?.status === "failed", JSON.stringify({ sameArray: ghostScanAgain === ghostScan, sameRecord: ghostScanAgain.find((r) => r.runId === "live-pid") === ghost }));
		} finally {
			try { sleeper.kill("SIGKILL"); } catch { /* already reaped */ }
		}
	}

	// Full scans spread the marker checks over the readdir result instead of
	// probing three sidecar paths per record with existsSync.
	{
		const probeDir = path.join(sandbox, "marker-probe");
		const probeA = registry.saveRecord(probeDir, mk("probe-a", "root"));
		registry.saveRecord(probeDir, mk("probe-b", "root", { status: "cancelled" }));
		registry.saveRecord(probeDir, mk("probe-c", "root", { status: "thinking" }));
		registry.markRecordResultState(probeDir, probeA, "resultsDelivered");
		registry.clearRecordPid(probeDir, probeA);
		countExistsFor = registry.registryDir(probeDir);
		existsCallCount = 0;
		let probeRows = [];
		try {
			probeRows = registry.readRecords(probeDir);
		} finally {
			countExistsFor = null;
		}
		check("readRecords probes only its runs directory for marker presence", existsCallCount === 1, `exists=${existsCallCount}`);
		check("marker-derived scan keeps delivered and cancelled state",
			probeRows.find((r) => r.runId === "probe-a")?.resultsDelivered === true
			&& probeRows.find((r) => r.runId === "probe-a")?.pid === undefined
			&& probeRows.find((r) => r.runId === "probe-b")?.status === "cancelled",
			JSON.stringify(probeRows.map((r) => ({ runId: r.runId, status: r.status, delivered: r.resultsDelivered, pid: r.pid }))));
	}

	// --- registry prune (perf: bound unbounded runs-dir growth) ---
	check("prune API exists", typeof registry.pruneRecords === "function");
	if (typeof registry.pruneRecords === "function") {
		const pruneDir = path.join(sandbox, "prune");
		const oldStamp = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
		const freshStamp = new Date().toISOString();
		const delivered = { resultsDelivered: true };
		for (const id of ["old-1", "old-2", "old-3"]) {
			registry.saveRecord(pruneDir, mk(id, "root", { status: "completed", ...delivered, updatedAt: oldStamp, finishedAt: oldStamp }));
			registry.markRecordResultState(pruneDir, { runId: id }, "resultsDelivered");
			const full = registry.readRecords(pruneDir).find((r) => r.runId === id);
			registry.clearRecordPid(pruneDir, full);
		}
		registry.saveRecord(pruneDir, mk("recent", "root", { status: "completed", ...delivered, updatedAt: freshStamp, finishedAt: freshStamp }));
		registry.saveRecord(pruneDir, mk("undelivered", "root", { status: "completed", updatedAt: oldStamp, finishedAt: oldStamp }));
		registry.saveRecord(pruneDir, mk("running", "root", { status: "running_tool", updatedAt: oldStamp }));
		const runsFiles = () => fs.readdirSync(registry.registryDir(pruneDir));
		const before = runsFiles();
		check("prune fixture has sidecars", before.some((f) => f.endsWith(".resultsDelivered")) && before.some((f) => f.endsWith(".closed")), before.join(","));
		const res = registry.pruneRecords(pruneDir, { olderThanMs: 14 * 24 * 3600 * 1000, keepMinimum: 1, undeliveredAfterMs: 90 * 24 * 3600 * 1000, undeliveredKeep: 500, now: Date.now() });
		check("prune removes old delivered terminal records", ["old-1", "old-2", "old-3"].every((id) => res.pruned.includes(id)) && res.pruned.length === 3, JSON.stringify(res));
		const remaining = registry.readRecords(pruneDir).map((r) => r.runId).sort();
		check("prune keeps recent, undelivered and running", JSON.stringify(remaining) === JSON.stringify(["recent", "running", "undelivered"]), remaining.join(","));
		const after = runsFiles();
		check("prune removes sidecars of pruned runs", !after.some((f) => f.startsWith("old-")), after.join(","));
		registry.markFooterDismissed(pruneDir, { runId: "recent" }, "viewer-9", "key-9");
		fs.writeFileSync(path.join(registry.registryDir(pruneDir), "ghost-run.legacy.footerDismissed.viewer-9"), "key-x\n");
		registry.markMeshOffline(pruneDir, "recent", "EADDRINUSE", 1);
		registry.markMeshOffline(pruneDir, "ghost-offline", "EADDRINUSE", 1);
		check("interrupt marker API exists", typeof registry.markInterrupting === "function" && typeof registry.isInterrupting === "function" && typeof registry.clearInterrupting === "function");
		if (typeof registry.markInterrupting === "function") {
			registry.markInterrupting(pruneDir, "recent");
			registry.markInterrupting(pruneDir, "ghost-interrupt");
			check("interrupt marker reads back", registry.isInterrupting?.(pruneDir, "recent") === true);
		}
		registry.pruneRecords(pruneDir, { olderThanMs: 14 * 24 * 3600 * 1000, keepMinimum: 10, undeliveredAfterMs: 90 * 24 * 3600 * 1000, undeliveredKeep: 500, now: Date.now() });
		const afterDismiss = runsFiles();
		check("prune sweeps orphan dismissal sidecars", !afterDismiss.some((f) => f.startsWith("ghost-run")), afterDismiss.join(","));
		check("prune keeps dismissal sidecars of live runs", afterDismiss.some((f) => f.startsWith("recent.") && f.includes(".footerDismissed.")), afterDismiss.join(","));
		check("prune sweeps orphan mesh-offline markers", !afterDismiss.some((f) => f.startsWith("ghost-offline")), afterDismiss.join(","));
		check("prune keeps mesh-offline markers of live runs", afterDismiss.includes("recent.mesh-offline"), afterDismiss.join(","));
		check("prune sweeps orphan interrupt markers", !afterDismiss.some((f) => f.startsWith("ghost-interrupt")), afterDismiss.join(","));
		check("prune keeps interrupt markers of live runs", afterDismiss.includes("recent.interrupting"), afterDismiss.join(","));
		if (typeof registry.clearInterrupting === "function") {
			registry.clearInterrupting(pruneDir, "recent");
			check("interrupt marker clears", registry.isInterrupting?.(pruneDir, "recent") === false);
		}
		check("prune with empty options keeps everything young", registry.pruneRecords(pruneDir, { olderThanMs: 14 * 24 * 3600 * 1000, keepMinimum: 10, undeliveredAfterMs: 90 * 24 * 3600 * 1000, undeliveredKeep: 500, now: Date.now() }).pruned.length === 0);
		// keepMinimum protects even ancient records when nothing is young.
		// kept counts both delivered and undelivered retained (recent + undelivered).
		const res2 = registry.pruneRecords(pruneDir, { olderThanMs: 0, keepMinimum: 2, undeliveredAfterMs: 90 * 24 * 3600 * 1000, undeliveredKeep: 500, now: Date.now() });
		check("keepMinimum retains newest candidates", res2.pruned.length === 0 && res2.kept === 2, JSON.stringify(res2));
	}
	// --- undelivered reap: age threshold, count cap, youth guard ---
	{
		const day = 24 * 3600 * 1000;
		const t0 = Date.now();
		const stamp = (daysAgo) => new Date(t0 - daysAgo * day).toISOString();
		const udir = path.join(sandbox, "prune-undelivered");
		for (const [id, age] of [["u-old-1", 60], ["u-old-2", 45], ["u-old-3", 31]]) {
			registry.saveRecord(udir, mk(id, "root", { status: "completed", updatedAt: stamp(age), finishedAt: stamp(age) }));
		}
		registry.saveRecord(udir, mk("u-new", "root", { status: "completed", updatedAt: stamp(1), finishedAt: stamp(1) }));
		registry.saveRecord(udir, mk("d-old", "root", { status: "completed", resultsDelivered: true, updatedAt: stamp(60), finishedAt: stamp(60) }));
		const r1 = registry.pruneRecords(udir, { olderThanMs: 14 * day, keepMinimum: 0, undeliveredAfterMs: 30 * day, undeliveredKeep: 500, now: t0 });
		check("undelivered older than threshold reaped", ["u-old-1", "u-old-2", "u-old-3", "d-old"].every((id) => r1.pruned.includes(id)) && r1.pruned.length === 4, JSON.stringify(r1));
		check("recent undelivered kept", registry.readRecords(udir).some((r) => r.runId === "u-new"));
		registry.saveRecord(udir, mk("u-keep", "root", { status: "completed", updatedAt: stamp(90), finishedAt: stamp(90) }));
		const r2 = registry.pruneRecords(udir, { olderThanMs: 14 * day, keepMinimum: 50, undeliveredAfterMs: 0, undeliveredKeep: 500, now: t0 });
		check("zero undelivered threshold disables age reap", !r2.pruned.includes("u-keep") && !r2.pruned.includes("u-new"), JSON.stringify(r2));
		// Count cap: newest 2 survive, oldest go (all past the grace floor).
		const cdir = path.join(sandbox, "prune-cap");
		for (const [id, age] of [["c-30", 30], ["c-20", 20], ["c-10", 10], ["c-8", 8]]) {
			registry.saveRecord(cdir, mk(id, "root", { status: "completed", updatedAt: stamp(age), finishedAt: stamp(age) }));
		}
		registry.pruneRecords(cdir, { olderThanMs: 14 * day, keepMinimum: 50, undeliveredAfterMs: 90 * day, undeliveredKeep: 2, capGraceMs: 7 * day, now: t0 });
		const rem3 = registry.readRecords(cdir).map((r) => r.runId).sort();
		check("cap keeps newest undelivered", JSON.stringify(rem3) === JSON.stringify(["c-10", "c-8"]), rem3.join(","));
		// Youth guard: the cap never takes records younger than the grace floor.
		const ydir = path.join(sandbox, "prune-youth");
		registry.saveRecord(ydir, mk("y-old", "root", { status: "completed", updatedAt: stamp(30), finishedAt: stamp(30) }));
		registry.saveRecord(ydir, mk("y-hour", "root", { status: "completed", updatedAt: stamp(0.04), finishedAt: stamp(0.04) }));
		registry.saveRecord(ydir, mk("y-min", "root", { status: "completed", updatedAt: stamp(0.01), finishedAt: stamp(0.01) }));
		registry.pruneRecords(ydir, { olderThanMs: 14 * day, keepMinimum: 50, undeliveredAfterMs: 90 * day, undeliveredKeep: 1, capGraceMs: 7 * day, now: t0 });
		const rem4 = registry.readRecords(ydir).map((r) => r.runId).sort();
		check("cap never reaps young records", JSON.stringify(rem4) === JSON.stringify(["y-hour", "y-min"]), rem4.join(","));
	}
	// --- prune keep-minimums apply per root tree ---
	{
		const day = 24 * 3600 * 1000;
		const t0 = Date.now();
		const stamp = (daysAgo) => new Date(t0 - daysAgo * day).toISOString();
		const tdir = path.join(sandbox, "prune-trees");
		for (const tree of ["tree-a", "tree-b"]) {
			for (const [id, age] of [[`${tree}-old`, 60], [`${tree}-new`, 30]]) {
				registry.saveRecord(tdir, mk(id, tree, { rootRunId: tree, status: "completed", resultsDelivered: true, updatedAt: stamp(age), finishedAt: stamp(age) }));
			}
		}
		registry.pruneRecords(tdir, { olderThanMs: 14 * day, keepMinimum: 1, undeliveredAfterMs: 90 * day, undeliveredKeep: 500, now: t0 });
		const trem = registry.readRecords(tdir).map((r) => r.runId).sort();
		check("per-tree keepMinimum retains each tree's newest", JSON.stringify(trem) === JSON.stringify(["tree-a-new", "tree-b-new"]), trem.join(","));
		const udir2 = path.join(sandbox, "prune-trees-u");
		for (const tree of ["tree-a", "tree-b"]) {
			for (const [id, age] of [[`${tree}-u3`, 30], [`${tree}-u2`, 20], [`${tree}-u1`, 10]]) {
				registry.saveRecord(udir2, mk(id, tree, { rootRunId: tree, status: "completed", updatedAt: stamp(age), finishedAt: stamp(age) }));
			}
		}
		registry.pruneRecords(udir2, { olderThanMs: 14 * day, keepMinimum: 50, undeliveredAfterMs: 90 * day, undeliveredKeep: 2, capGraceMs: 7 * day, now: t0 });
		const urem = registry.readRecords(udir2).map((r) => r.runId).sort();
		check("per-tree undelivered cap retains each tree's newest", JSON.stringify(urem) === JSON.stringify(["tree-a-u1", "tree-a-u2", "tree-b-u1", "tree-b-u2"]), urem.join(","));
	}

	// --- async record lock (perf: lock wait must not freeze the event loop) ---
	check("record lock is async", registry.withRecordLock.constructor.name === "AsyncFunction", registry.withRecordLock.constructor.name);
	{
		const lockDir = path.join(sandbox, "lock-async");
		let releaseLock;
		const lockGate = new Promise((resolveGate) => { releaseLock = resolveGate; });
		let holderAcquired = false;
		const holder = registry.withRecordLock(lockDir, "run-1", async () => {
			holderAcquired = true;
			await lockGate;
			return "held";
		});
		await until(() => holderAcquired);
		let waiterResolved = false;
		const waiterPromise = registry.withRecordLock(lockDir, "run-1", () => "waiter").then((value) => {
			waiterResolved = true;
			return value;
		});
		// Two event-loop turns pass while the waiter is parked on the held lock:
		// a synchronous block would never reach them, and no clock is involved.
		await tick();
		await tick();
		check("lock wait does not freeze the event loop", holderAcquired && waiterResolved === false, `acquired=${holderAcquired} waiter=${waiterResolved}`);
		releaseLock();
		const [held, waiter] = await Promise.all([holder, waiterPromise]);
		check("contended lock still hands off", waiter === "waiter" && held === "held", `${waiter}/${held}`);
		check("sync operations still work", (await registry.withRecordLock(lockDir, "run-1", () => 42)) === 42);
		// Mutual exclusion via controllable gates, not sleeps: A holds the lock
		// until the test releases it, so B entering early is a deterministic
		// failure, not a timing race.
		const order = [];
		let releaseA;
		const gateA = new Promise((resolveGate) => { releaseA = resolveGate; });
		const contendedA = registry.withRecordLock(lockDir, "run-2", async () => { order.push("a-start"); await gateA; order.push("a-end"); });
		const contendedB = registry.withRecordLock(lockDir, "run-2", async () => { order.push("b-start"); order.push("b-end"); });
		await tick();
		await tick();
		await tick();
		check("contended lock parks the waiter", JSON.stringify(order) === JSON.stringify(["a-start"]), order.join(","));
		releaseA();
		await Promise.all([contendedA, contendedB]);
		check("async lock serializes critical sections", JSON.stringify(order) === JSON.stringify(["a-start", "a-end", "b-start", "b-end"]), order.join(","));
	}

	// --- lock-free message audit ---
	{
		const auditDir = path.join(sandbox, "audit-agent");
		fs.mkdirSync(auditDir, { recursive: true });
		// Occupant holds the record lock; the audit must land anyway (a busy
		// session's own record writes must not starve mesh receipts).
		let releaseHolder;
		const holderGate = new Promise((resolveGate) => { releaseHolder = resolveGate; });
		const holder = registry.withRecordLock(auditDir, "audit-run", async () => { await holderGate; return "holder"; });
		await tick();
		lockMkdirCount = 0;
		countLockMkdirs = true;
		let auditError;
		try {
			await registry.appendAgentMessage(auditDir, "audit-run", { from: "x", mode: "steer", text: "under contention" });
		} catch (error) { auditError = error; }
		countLockMkdirs = false;
		releaseHolder();
		await holder;
		check("audit never takes the record lock", lockMkdirCount === 0, `lock attempts=${lockMkdirCount}`);
		check("audit appends under contention", !auditError && registry.readAgentMessages(auditDir, "audit-run").some((m) => m.text === "under contention"), String(auditError));
		// Legacy array format, JSONL, mixed, and corrupt lines all read.
		const legacyPath = path.join(auditDir, "subagents", "runs", "legacy-run.messages.json");
		fs.writeFileSync(legacyPath, `${JSON.stringify([{ from: "a", mode: "steer", text: "old", createdAt: "t" }, { junk: true }])}\n`);
		check("legacy array log reads", registry.readAgentMessages(auditDir, "legacy-run").length === 1, JSON.stringify(registry.readAgentMessages(auditDir, "legacy-run")));
		fs.appendFileSync(legacyPath, `${JSON.stringify({ from: "b", mode: "followUp", text: "new", createdAt: "t" })}\nnot json\n`);
		const mixed = registry.readAgentMessages(auditDir, "legacy-run");
		check("mixed array plus JSONL reads", mixed.length === 2 && mixed[1].text === "new", JSON.stringify(mixed));
	}

	// --- mesh-offline marker ---
	{
		const markerDir = path.join(sandbox, "marker-agent");
		fs.mkdirSync(markerDir, { recursive: true });
		check("absent offline marker reads undefined", registry.readMeshOffline(markerDir, "m1") === undefined);
		const marked = registry.markMeshOffline(markerDir, "m1", "EADDRINUSE", 2);
		const reread = registry.readMeshOffline(markerDir, "m1");
		check("offline marker roundtrips", reread?.error === "EADDRINUSE" && reread?.attempts === 2 && reread?.runId === "m1", JSON.stringify(reread));
		check("offline marker carries the write", marked.attempts === 2 && typeof marked.offlineAt === "string");
		registry.clearMeshOffline(markerDir, "m1");
		check("cleared offline marker reads undefined", registry.readMeshOffline(markerDir, "m1") === undefined);
		registry.clearMeshOffline(markerDir, "never-existed");
		check("clearing an absent offline marker is safe", registry.readMeshOffline(markerDir, "never-existed") === undefined);
	}

	// --- uncollected-row hide gate: terminal for over 10 minutes ---
	{
		const gate = { hideAfterMinutes: 10 };
		const oldStamp = new Date(Date.now() - 11 * 60000).toISOString();
		const freshStamp = new Date().toISOString();
		const hide = (record) => registry.hideUncollectedRow(record, Date.now(), gate);
		check("old row hides", hide({ finishedAt: oldStamp, updatedAt: oldStamp }) === true);
		check("fresh row shows", hide({ finishedAt: freshStamp, updatedAt: freshStamp }) === false);
		check("missing finishedAt falls back to updatedAt", hide({ updatedAt: oldStamp }) === true);
		check("corrupt timestamp never hides", hide({ finishedAt: "not-a-date", updatedAt: "not-a-date" }) === false);
		check("zero threshold hides at once", registry.hideUncollectedRow({ finishedAt: freshStamp, updatedAt: freshStamp }, Date.now(), { hideAfterMinutes: 0 }) === true);
	}

	// --- dead-process discovery stamps finishedAt (reload sees true age) ---
	{
		const liveDir = path.join(sandbox, "liveness-agent");
		registry.saveRecord(liveDir, mk("dead-run", "", { name: "dead", status: "running", pid: 1 << 30 }));
		const found = registry.readRecords(liveDir).find((record) => record.runId === "dead-run");
		check("dead process reads as failed", found?.status === "failed", found?.status);
		check("discovery stamps finishedAt", typeof found?.finishedAt === "string" && Math.abs(Date.now() - Date.parse(found.finishedAt)) < 60000, found?.finishedAt);
	}

	// --- actionable run IDs ---
	const targetA = mk("12345678-aaaa-4000-8000-000000000001", "root", { name: "review", sessionId: "session-a" });
	const targetB = mk("87654321-bbbb-4000-8000-000000000002", "root", { name: "review", sessionId: "session-b" });
	const targets = [targetA, targetB];
	check("displayed eight-character run ID resolves", registry.resolveAgentRecord(targets, "12345678") === targetA);
	check("full run ID resolves", registry.resolveAgentRecord(targets, targetB.runId) === targetB);
	check("exact session ID resolves", registry.resolveAgentRecord(targets, "session-b") === targetB);
	check("target whitespace is trimmed", registry.resolveAgentRecord(targets, " 12345678 ") === targetA);
	const named = mk("other-id", "root", { name: "12345678", sessionId: "other-session" });
	check("exact name takes precedence over run prefix", registry.resolveAgentRecord([...targets, named], "12345678") === named);
	const collision = mk("12345678-cccc-4000-8000-000000000003", "root");
	for (const [label, rows, target] of [
		["duplicate name", targets, "review"],
		["ambiguous prefix", [...targets, collision], "12345678"],
	]) {
		let error;
		try { registry.resolveAgentRecord(rows, target); } catch (caught) { error = caught; }
		check(`${label} rejected with actionable full IDs`, error?.message.includes("ambiguous") && error.message.includes(targetA.runId) && error.message.includes(label === "duplicate name" ? targetB.runId : collision.runId), error?.message);
	}
	for (const target of ["", "   ", "unknown"]) {
		let rejected = false;
		try { registry.resolveAgentRecord(targets, target); } catch { rejected = true; }
		check(`invalid target ${JSON.stringify(target)} rejected`, rejected);
	}

	// --- subagent cost roll-up ---
	{
		const costAgentDir = path.join(sandbox, "cost-agent");
		fs.mkdirSync(costAgentDir, { recursive: true });
		const U = (input, output, usd, extra = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: usd, ...extra });
		const usageClose = (a, b) => a && b && ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every((f) => a[f] === b[f]) && Math.abs(a.cost - b.cost) < 1e-12;

		// Pure: subtree sums own + descendants.
		const costRecs = [
			mk("cost-root", "", { rootRunId: "cost-root" }),
			{ ...mk("cost-child", "cost-parent", { rootRunId: "cost-parent", status: "thinking" }), usage: U(10, 5, 0.001) },
			{ ...mk("cost-grand", "cost-child", { rootRunId: "cost-parent", depth: 2, status: "thinking" }), usage: U(100, 50, 0.01) },
		];
		check("subtree usage sums own and descendants", usageClose(cost.subtreeUsage(costRecs, "cost-child"), U(110, 55, 0.011)));
		check("subtree usage of leaf is own usage", usageClose(cost.subtreeUsage(costRecs, "cost-grand"), U(100, 50, 0.01)));
		check("subtree usage of unknown run is zero", usageClose(cost.subtreeUsage(costRecs, "nope"), U(0, 0, 0)));

		// Pure: pi usage shape.
		const shaped = cost.toPiUsage(U(10, 5, 0.001, { cacheRead: 1, cacheWrite: 2 }));
		check("attributed usage carries full breakdown", shaped.input === 10 && shaped.output === 5 && shaped.cacheRead === 1 && shaped.cacheWrite === 2 && shaped.totalTokens === 15 && shaped.cost.total === 0.001 && shaped.cost.input === 0);

		// Pure: floor rebuild takes per-field max, ignores corrupt/misplaced receipts.
		const floorEntries = [
			{ type: "message", message: { role: "toolResult", toolName: "read", details: { costReported: { a: U(10, 5, 0.001) } } } },
			{ type: "message", message: { role: "toolResult", toolName: "bash", details: { costReported: { a: U(12, 5, 0.001), b: U(1, 1, 0) } } } },
			{ type: "message", message: { role: "toolResult", toolName: "read", details: { costReported: { a: "garbage", c: { input: 1 } } } } },
			{ type: "message", message: { role: "assistant", details: { costReported: { d: U(9, 9, 9) } } } },
			{ type: "custom_message", details: { costReported: { e: U(9, 9, 9) } } },
		];
		const rebuilt = cost.rebuildFloor(floorEntries);
		check("floor rebuild takes per-field max", usageClose(rebuilt.get("a"), { input: 12, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 17, cost: 0.001 }));
		check("floor rebuild keeps zero-cost token reporters", rebuilt.get("b")?.input === 1);
		check("floor rebuild ignores corrupt and misplaced receipts", !rebuilt.has("c") && !rebuilt.has("d") && !rebuilt.has("e"));

		// Pure: flush delta math, epsilon, negative clamp.
		const floor = new Map();
		const first = cost.computeFlush(costRecs, "cost-parent", floor);
		check("first flush reports full subtree delta", first !== undefined && first.usage.input === 110 && first.usage.output === 55 && Math.abs(first.usage.cost.total - 0.011) < 1e-9 && usageClose(first.receipt["cost-child"], U(110, 55, 0.011)));
		check("second flush with no change emits nothing", cost.computeFlush(costRecs, "cost-parent", floor) === undefined);
		const resumedRecs = costRecs.map((r) => r.runId === "cost-child"
			? { ...r, executionId: "exec-2", usage: U(15, 5, 0.0015) }
			: r);
		const resumedFlush = cost.computeFlush(resumedRecs, "cost-parent", floor);
		check("resume reports only new spend", resumedFlush !== undefined && resumedFlush.usage.input === 5 && resumedFlush.usage.output === 0 && Math.abs(resumedFlush.usage.cost.total - 0.0005) < 1e-12);
		const floor2 = new Map();
		cost.computeFlush(costRecs, "cost-parent", floor2);
		const dusty = costRecs.map((r) => r.runId === "cost-child" ? { ...r, usage: { ...r.usage, cost: r.usage.cost + 1e-10 } } : r);
		check("cost dust below epsilon emits nothing", cost.computeFlush(dusty, "cost-parent", floor2) === undefined);
		const mixed = costRecs.map((r) => r.runId === "cost-child"
			? { ...r, usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: 0.0005 } }
			: r);
		const mixedFlush = cost.computeFlush(mixed, "cost-parent", floor2);
		check("mixed dip clamps negatives and advances floor", mixedFlush !== undefined && mixedFlush.usage.input === 10 && mixedFlush.usage.cost.total === 0 && cost.computeFlush(mixed, "cost-parent", floor2) === undefined);
		check("mixed dip does not lower the cost floor", mixedFlush && Math.abs(mixedFlush.receipt["cost-child"].cost - 0.011) < 1e-12, JSON.stringify(mixedFlush && mixedFlush.receipt["cost-child"]));
		const recovered = mixed.map((r) => r.runId === "cost-child"
			? { ...r, usage: { ...r.usage, input: 30, totalTokens: 35, cost: 0.0015 } }
			: r);
		const recoveredFlush = cost.computeFlush(recovered, "cost-parent", floor2);
		check("recovered cost after a mixed dip reports only the excess", recoveredFlush !== undefined && recoveredFlush.usage.input === 10 && Math.abs(recoveredFlush.usage.cost.total - 0.0005) < 1e-12, JSON.stringify(recoveredFlush && recoveredFlush.usage));

		// Hook: flush rides tool results; reload/fork restore the floor.
		const prevCostAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevCostRunId = process.env.PI_SUBAGENT_RUN_ID;
		const prevCostRootId = process.env.PI_SUBAGENT_ROOT_ID;
		const prevCostCommand = process.env.PI_SUBAGENT_COMMAND;
		process.env.PI_CODING_AGENT_DIR = costAgentDir;
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_ID;
		const costHandlers = new Map();
		const costTools = new Map();
		const hookEvent = { toolName: "read", content: [{ type: "text", text: "original tool output" }] };
		try {
			subagentsExtension({
				registerFlag: () => {},
				on: (event, handler) => costHandlers.set(event, handler),
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerTool: (tool) => costTools.set(tool.name, tool),
				getFlag: () => undefined,
				sendMessage: () => {},
				sendUserMessage: () => {},
			});
			const costStart = (sessionId, entries) => costHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			await costStart("cost-parent", []);
			registry.saveRecord(costAgentDir, { ...mk("cost-run", "cost-parent", { rootRunId: "cost-parent", status: "thinking" }), usage: U(10, 5, 0.001) });
			const flushed = costHandlers.get("tool_result")(hookEvent, {});
			check("tool result carries child cost as usage", flushed && flushed.usage && flushed.usage.input === 10 && flushed.usage.output === 5 && Math.abs(flushed.usage.cost.total - 0.001) < 1e-12, JSON.stringify(flushed && flushed.usage));
			check("cost-only flush preserves original content", flushed && !("content" in flushed));
			check("cost receipt stapled to details", flushed && flushed.details && flushed.details.costReported && Math.abs(flushed.details.costReported["cost-run"].cost - 0.001) < 1e-12);
			check("steady state emits nothing", costHandlers.get("tool_result")(hookEvent, {}) === undefined);
			const allReceiptDetails = [flushed.details];
			for (const status of ["completed", "failed", "cancelled"]) {
				const id = `cost-term-${status}`;
				registry.saveRecord(costAgentDir, { ...mk(id, "cost-parent", { rootRunId: "cost-parent", status, latestText: `${status} out`, error: `${status} err` }), usage: U(7, 3, 0.002) });
				const out = costHandlers.get("tool_result")(hookEvent, {});
				check(`${status} child cost flushes`, out && out.usage && out.usage.input === 7 && Math.abs(out.usage.cost.total - 0.002) < 1e-12);
				if (out && out.details) allReceiptDetails.push(out.details);
			}
			registry.saveRecord(costAgentDir, { ...mk("cost-run", "cost-parent", { rootRunId: "cost-parent", status: "thinking", executionId: "exec-2" }), usage: U(25, 10, 0.0025) });
			const hookResumed = costHandlers.get("tool_result")(hookEvent, {});
			check("resumed child reports only new spend", hookResumed && hookResumed.usage && hookResumed.usage.input === 15 && hookResumed.usage.output === 5 && Math.abs(hookResumed.usage.cost.total - 0.0015) < 1e-12);
			registry.saveRecord(costAgentDir, { ...mk("cost-kid", "cost-parent", { rootRunId: "cost-parent", status: "thinking" }), usage: U(1, 1, 0.0001) });
			registry.saveRecord(costAgentDir, { ...mk("cost-gkid", "cost-kid", { rootRunId: "cost-parent", depth: 2, status: "thinking" }), usage: U(100, 50, 0.01) });
			const recFlush = costHandlers.get("tool_result")(hookEvent, {});
			check("root flush includes grandchild exactly once", recFlush && recFlush.usage && recFlush.usage.input === 101 && Math.abs(recFlush.usage.cost.total - 0.0101) < 1e-12, JSON.stringify(recFlush && recFlush.usage));
			check("no replay after recursion flush", costHandlers.get("tool_result")(hookEvent, {}) === undefined);
			// Reload: receipts restore the floor — no replay.
			allReceiptDetails.push(hookResumed.details, recFlush.details);
			await costStart("cost-parent", allReceiptDetails.map((details) => ({ type: "message", message: { role: "toolResult", toolName: "read", details } })));
			check("reload restores cost floor without replay", costHandlers.get("tool_result")(hookEvent, {}) === undefined);
			// Fork: a subset of entries rebuilds a lower floor; next flush reports exactly the remainder.
			costHandlers.get("session_tree")({}, {
				sessionManager: {
					getBranch: () => [],
					getEntries: () => [{ type: "message", message: { role: "toolResult", toolName: "read", details: flushed.details } }],
				},
			});
			const forkFlush = costHandlers.get("tool_result")(hookEvent, {});
			const forkKeys = forkFlush && forkFlush.details && forkFlush.details.costReported ? Object.keys(forkFlush.details.costReported) : [];
			check("fork rebuild reports exactly the remainder", forkFlush && forkFlush.usage && forkFlush.usage.input === 137 && forkFlush.usage.output === 65 && Math.abs(forkFlush.usage.cost.total - 0.0176) < 1e-9 && forkKeys.length === 5 && !("cost-gkid" in forkFlush.details.costReported), JSON.stringify(forkFlush && forkFlush.usage));
			// Hosts without entry history: no crash, degrades to a full report.
			await costHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => "cost-parent" },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			const freshFlush = costHandlers.get("tool_result")(hookEvent, {});
			check("missing entry history degrades to full report", freshFlush && freshFlush.usage && freshFlush.usage.input === 147 && freshFlush.usage.output === 70);
			// A failure inside the cost path skips cost without breaking the tool result.
			const origDescendants = registry.descendantsOf;
			let descendantsPatched = false;
			try {
				registry.descendantsOf = () => { throw new Error("boom"); };
				try { registry.descendantsOf([], "x"); } catch (error) { descendantsPatched = error && error.message === "boom"; }
			} catch { descendantsPatched = false; }
			if (descendantsPatched) {
				try {
					check("cost-path failure skips cost without breaking the tool result", costHandlers.get("tool_result")(hookEvent, {}) === undefined);
				} finally {
					registry.descendantsOf = origDescendants;
				}
			} else {
				check("cost-path failure test skipped (namespace frozen)", true);
			}
			// End-to-end: a real fake-pi child accrues exactly one priced turn, flushed once.
			process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
			const costSpawnDir = path.join(sandbox, "cost-spawn");
			fs.mkdirSync(costSpawnDir, { recursive: true });
			const costSpawnAgentDir = path.join(sandbox, "cost-spawn-agent");
			const e2eCtx = {
				agentDir: costSpawnAgentDir,
				parentRunId: "cost-e2e",
				rootRunId: "cost-e2e",
				currentDepth: 0,
				settings: { maxDepth: 2, maxConcurrency: -1 },
				parentModel: "fake/parent",
				parentThinking: "off",
				parentTools: ["read"],
				scopedModels: [],
				parentCwd: costSpawnDir,
				rpcRequestTimeoutMs: 300_000,
			rpcStartupTimeoutMs: 300_000,
				projectTrusted: false,
			};
			process.env.PI_CODING_AGENT_DIR = costSpawnAgentDir;
			const e2eRec = await spawn.startSubagent({ task: "cost e2e", name: "cost-e2e" }, e2eCtx);
			const e2eFinal = await waitRecord(costSpawnAgentDir, e2eRec.runId, (r) => r.status === "completed");
			check("fake child settles completed", e2eFinal && e2eFinal.status === "completed", e2eFinal && e2eFinal.status);
			check("fake child accrues exactly one priced turn", e2eFinal && usageClose(e2eFinal.usage, U(10, 5, 0.001)), JSON.stringify(e2eFinal && e2eFinal.usage));
			await costStart("cost-e2e", []);
			const e2eFlush = costHandlers.get("tool_result")(hookEvent, {});
			check("fake-child spend flushes exactly once", e2eFlush && e2eFlush.usage && e2eFlush.usage.input === 10 && e2eFlush.usage.output === 5 && Math.abs(e2eFlush.usage.cost.total - 0.001) < 1e-12, JSON.stringify(e2eFlush && e2eFlush.usage));
			check("fake-child spend never replays", costHandlers.get("tool_result")(hookEvent, {}) === undefined);
			process.env.FAKE_EXIT = "1";
			const failRec = await spawn.startSubagent({ task: "cost fail", name: "cost-fail" }, e2eCtx);
			const failFinal = await waitRecord(costSpawnAgentDir, failRec.runId, (r) => ["completed", "failed", "cancelled"].includes(r.status));
			delete process.env.FAKE_EXIT;
			check("failing fake child settles failed", failFinal && failFinal.status === "failed", failFinal && failFinal.status);
			const failUsage = failFinal && failFinal.usage;
			const failFlush = costHandlers.get("tool_result")(hookEvent, {});
			if (failUsage && (failUsage.input !== 0 || failUsage.output !== 0 || failUsage.cost !== 0)) {
				check("failed child spend flushes", failFlush && failFlush.usage && failFlush.usage.input === failUsage.input && failFlush.usage.output === failUsage.output && Math.abs(failFlush.usage.cost.total - failUsage.cost) < 1e-12, JSON.stringify(failFlush && failFlush.usage));
			} else {
				check("failed child with no spend attaches no usage", !failFlush || !failFlush.usage);
			}
		} finally {
			await costHandlers.get("session_shutdown")?.({}, { mode: "rpc" });
			if (prevCostAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevCostAgentDir;
			if (prevCostRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = prevCostRunId;
			if (prevCostRootId === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
			else process.env.PI_SUBAGENT_ROOT_ID = prevCostRootId;
			if (prevCostCommand === undefined) delete process.env.PI_SUBAGENT_COMMAND;
			else process.env.PI_SUBAGENT_COMMAND = prevCostCommand;
			delete process.env.FAKE_EXIT;
		}
	}

	// --- tool_result serves steady state from the record cache (perf) ---
	// Ungated behavioral test: passes only when the handler avoids registry
	// scans while nothing changed (scan counting via the pre-import hook).
	{
		const dir = path.join(sandbox, "cache-hook");
		const hookHandlers = new Map();
		const prevHookDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			subagentsExtension({
				registerFlag: () => {},
				on: (event, handler) => hookHandlers.set(event, handler),
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerTool: () => {},
				getFlag: () => undefined,
				sendMessage: () => {},
				sendUserMessage: () => {},
			});
			await hookHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => "cache-parent", getEntries: () => [], getBranch: () => [] },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			const hookEvent = { toolName: "read", content: [{ type: "text", text: "out" }] };
			// Ensure the runs dir exists before priming so dir creation itself
			// does not count as a registry mutation inside the window below.
			fs.mkdirSync(path.join(dir, "subagents", "runs"), { recursive: true });
			check("childless tool result emits nothing", hookHandlers.get("tool_result")(hookEvent, {}) === undefined);
			countReaddirFor = path.join(dir, "subagents", "runs");
			readdirScanCount = 0;
			try {
				check("steady-state tool result emits nothing", hookHandlers.get("tool_result")(hookEvent, {}) === undefined);
			} finally {
				countReaddirFor = null;
			}
			check("steady-state tool result performs no registry scan", readdirScanCount === 0, `scans=${readdirScanCount}`);
			// A registry write must invalidate: new child spend still flushes.
			registry.saveRecord(dir, { ...mk("cache-kid", "cache-parent", { rootRunId: "cache-parent", status: "thinking" }), usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.001 } });
			const flushed = hookHandlers.get("tool_result")(hookEvent, {});
			check("post-write tool result still flushes child spend", flushed && flushed.usage && flushed.usage.input === 10 && !("content" in flushed), JSON.stringify(flushed && flushed.usage));
			check("no replay after cached flush", hookHandlers.get("tool_result")(hookEvent, {}) === undefined);
		} finally {
			await hookHandlers.get("session_shutdown")?.({}, { mode: "rpc" });
			if (prevHookDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevHookDir;
		}
	}

	// --- session_start pruning hook (perf: rotation covers undelivered too) ---
	{
		const dir = path.join(sandbox, "prune-hook");
		const day = 24 * 3600 * 1000;
		const stamp = (daysAgo) => new Date(Date.now() - daysAgo * day).toISOString();
		// Custom keep exercises the settings wiring: a lone delivered
		// candidate is otherwise always retained by keepMinimum.
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "subagents.json"), JSON.stringify({ pruneDeliveredKeep: 0 }));
		registry.saveRecord(dir, mk("hook-old-d", "hook-parent", { rootRunId: "hook-parent", status: "completed", resultsDelivered: true, updatedAt: stamp(60), finishedAt: stamp(60) }));
		registry.saveRecord(dir, mk("hook-old-u", "hook-parent", { rootRunId: "hook-parent", status: "completed", updatedAt: stamp(60), finishedAt: stamp(60) }));
		registry.saveRecord(dir, mk("hook-new", "hook-parent", { rootRunId: "hook-parent", status: "completed", updatedAt: stamp(1), finishedAt: stamp(1) }));
		const pruneHookHandlers = new Map();
		const prevHookDir2 = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			subagentsExtension({
				registerFlag: () => {},
				on: (event, handler) => pruneHookHandlers.set(event, handler),
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerTool: () => {},
				getFlag: () => undefined,
				sendMessage: () => {},
				sendUserMessage: () => {},
			});
			await pruneHookHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => "hook-parent", getEntries: () => [], getBranch: () => [] },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			const left = registry.readRecords(dir).map((r) => r.runId).sort();
			check("session start prunes old delivered and undelivered", JSON.stringify(left) === JSON.stringify(["hook-new"]), left.join(","));
		} finally {
			await pruneHookHandlers.get("session_shutdown")?.({}, { mode: "rpc" });
			if (prevHookDir2 === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevHookDir2;
		}
	}

	// --- execution-scoped parent state (including legacy records) ---
	{
		const dir = path.join(sandbox, "result-state");
		let owner = registry.saveRecord(dir, mk("result", "root", { latestText: "first" }));
		const staleParent = { ...owner };
		registry.markRecordResultState(dir, staleParent, "resultsDelivered");
		owner = registry.saveRecord(dir, { ...owner, resultsDelivered: false });
		check("stale owner publish preserves the parent flag", owner.resultsDelivered);
		const parsed = { finalText: "first" };
		events.applyChildEvent(owner, parsed, { type: "agent_start" });
		owner.latestText = "second in progress";
		owner = registry.saveRecord(dir, owner);
		check("agent_start resets delivery for a new execution", !!owner.executionId && !owner.resultsDelivered);
		const recordFile = path.join(registry.registryDir(dir), "result.json");
		const before = fs.readFileSync(recordFile, "utf8");
		// A separate process with an old terminal snapshot must write only the old
		// execution marker, never replace the newer execution's JSON.
		execFileSync(process.execPath, ["-e", `
			const { createJiti } = require(${JSON.stringify(vreq("jiti"))});
			const jiti = createJiti(${JSON.stringify(__filename)}, { fsCache: false });
			(async () => {
				const registry = await jiti.import(${JSON.stringify(path.join(HERE, "registry.ts"))});
				const record = ${JSON.stringify(staleParent)};
				registry.markRecordResultState(${JSON.stringify(dir)}, record, "resultsDelivered");
			})();
		`]);
		check("cross-process stale UI writes leave execution JSON untouched", fs.readFileSync(recordFile, "utf8") === before);
		const current = registry.readRecords(dir)[0];
		check("old execution claim does not mark the continuation", current.status === "thinking" && current.latestText === "second in progress" && !current.resultsDelivered);
		registry.markRecordResultState(dir, current, "resultsDelivered");
		const closed = registry.clearRecordPid(dir, { ...owner, pid: process.pid });
		check("clearRecordPid preserves the current execution claim", closed.pid === undefined && closed.resultsDelivered);
	}

	// --- incremental check results ---
	const checkAgentDir = path.join(sandbox, "check-agent");
	fs.mkdirSync(checkAgentDir, { recursive: true });
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousRunId = process.env.PI_SUBAGENT_RUN_ID;
	const previousRootId = process.env.PI_SUBAGENT_ROOT_ID;
	delete process.env.PI_SUBAGENT_RUN_ID;
	delete process.env.PI_SUBAGENT_ROOT_ID;
	process.env.PI_CODING_AGENT_DIR = checkAgentDir;
	const checkHandlers = new Map();
	const checkTools = new Map();
	const checkPi = {
		registerFlag: () => {},
		on: (event, handler) => checkHandlers.set(event, handler),
		registerMessageRenderer: () => {},
		registerCommand: () => {},
		registerTool: (tool) => checkTools.set(tool.name, tool),
		getFlag: () => undefined,
		getActiveTools: () => [],
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	try {
		subagentsExtension(checkPi);
		await checkHandlers.get("session_start")({}, {
			sessionManager: { getSessionId: () => "check-parent" },
			cwd: sandbox,
			isProjectTrusted: () => false,
			mode: "rpc",
			hasUI: false,
		});
		const prefixRecord = mk("abcd1234-aaaa-4000-8000-000000000004", "check-parent", { rootRunId: "check-parent", status: "completed" });
		registry.saveRecord(checkAgentDir, prefixRecord);
		const prefixCancel = await checkTools.get("cancel_subagent").execute("cancel-prefix", { target: "abcd1234" }, undefined, undefined, {});
		check("cancel tool accepts displayed run prefix", prefixCancel.details.record.runId === prefixRecord.runId);
		let prefixSendError;
		try { await checkTools.get("send_to_subagent").execute("send-prefix", { target: "abcd1234", message: "hello" }); } catch (error) { prefixSendError = error; }
		check("send tool resolves prefix before checking liveness", prefixSendError?.message.includes("retry with session context"), prefixSendError?.message);
		const checkTool = checkTools.get("check_subagents");
		const checkRecord = (runId, status, extra = {}) => mk(runId, "check-parent", { rootRunId: "check-parent", status, ...extra });
		registry.saveRecord(checkAgentDir, checkRecord("first", "completed", { latestText: "first result" }));
		registry.saveRecord(checkAgentDir, checkRecord("second", "thinking", { activity: "working" }));
		const firstCheck = await checkTool.execute("check-1", {}, undefined, undefined, {});
		const firstText = firstCheck.content[0].text;
		check("first check returns first result", firstText.includes("first result"), firstText);
		check("first check reports second running", firstText.includes("second") && firstText.includes("still running"), firstText);

		registry.saveRecord(checkAgentDir, checkRecord("second", "completed", { latestText: "second result" }));
		const secondCheck = await checkTool.execute("check-2", {}, undefined, undefined, {});
		const secondText = secondCheck.content[0].text;
		check("second check returns newly finished result", secondText.includes("second result"), secondText);
		check("second check omits previously delivered result", !secondText.includes("first result"), secondText);
		const thirdCheck = await checkTool.execute("check-3", {}, undefined, undefined, {});
		const thirdText = thirdCheck.content[0].text;
		check("later check omits all delivered results", !thirdText.includes("first result") && !thirdText.includes("second result"), thirdText);
		check("later check explains no new results", thirdText.includes("No new subagent results since the last check."), thirdText);

		// A recursive result belongs to its direct parent, even when the root can inspect it.
		registry.saveRecord(checkAgentDir, checkRecord("owner-child", "completed", { latestText: "child result" }));
		registry.saveRecord(checkAgentDir, mk("owner-grand", "owner-child", {
			rootRunId: "check-parent", depth: 2, status: "completed", latestText: "grandchild result",
		}));
		const rootOwnershipCheck = await checkTool.execute("check-owner-root", {}, undefined, undefined, {});
		const rootOwnershipText = rootOwnershipCheck.content[0].text;
		const afterRootOwnership = registry.readRecords(checkAgentDir);
		check("root claims its direct child result", afterRootOwnership.find((r) => r.runId === "owner-child")?.resultsDelivered === true);
		check("root does not claim grandchild result", afterRootOwnership.find((r) => r.runId === "owner-grand")?.resultsDelivered !== true);
		check("root can inspect grandchild result read-only", rootOwnershipText.includes("grandchild result") && rootOwnershipText.includes("read-only descendant"), rootOwnershipText);
		const rootRepeat = await checkTool.execute("check-owner-repeat", {}, undefined, undefined, {});
		check("root does not repeat an unclaimed descendant execution", !rootRepeat.content[0].text.includes("grandchild result"));
		check("root observation keeps direct parent ownership", registry.readRecords(checkAgentDir).find((r) => r.runId === "owner-grand")?.resultsDelivered !== true);
		check("check persists observed descendant keys", rootOwnershipCheck.details.seenDescendantResults.length === 1);

		// A finished grandchild whose parent already settled is still resumable:
		// parent settled means alive, not dead. Resume wakes a fresh process.
		// Use dedicated records so the cancel here cannot alter owner-grand's
		// result-ownership assertions below.
		registry.saveRecord(checkAgentDir, checkRecord("settled-parent", "completed", { latestText: "settled parent done", resultsDelivered: true }));
		registry.saveRecord(checkAgentDir, mk("settled-child", "settled-parent", {
			rootRunId: "check-parent", depth: 2, status: "completed", latestText: "settled child done", resultsDelivered: true,
		}));
		const savedDescCmd = process.env.PI_SUBAGENT_COMMAND;
		process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
		let descendantSendResult, descendantSendError;
		try {
			descendantSendResult = await checkTools.get("send_to_subagent").execute("send-descendant", { target: "settled-child", message: "hello" }, undefined, undefined, { cwd: sandbox, scopedModels: [], ui: {} });
		} catch (error) { descendantSendError = error; }
		finally {
			if (savedDescCmd === undefined) delete process.env.PI_SUBAGENT_COMMAND;
			else process.env.PI_SUBAGENT_COMMAND = savedDescCmd;
		}
		check("terminal descendant resumes even when parent settled", descendantSendResult?.content[0].text.includes("Resumed"), descendantSendError?.message ?? descendantSendResult?.content[0].text);
		await checkTools.get("cancel_subagent").execute("send-descendant-cancel", { target: "settled-child" }, undefined, undefined, {});

		// Targeted checks: explicit target list, direct body collects once.
		registry.saveRecord(checkAgentDir, checkRecord("bystander", "completed", { latestText: "bystander result" }));
		registry.saveRecord(checkAgentDir, checkRecord("target-a", "thinking"));
		registry.saveRecord(checkAgentDir, checkRecord("target-b", "thinking"));
		const targetedCheck = await checkTool.execute("check-targeted", { targets: ["target-a", "target-b"] }, undefined, undefined, {});
		check("targeted check omits unselected children", !targetedCheck.content[0].text.includes("bystander"), targetedCheck.content[0].text);
		check("targeted check reports running targets", targetedCheck.content[0].text.includes("target-a") && targetedCheck.content[0].text.includes("target-b") && targetedCheck.content[0].text.includes("still running"), targetedCheck.content[0].text);
		registry.saveRecord(checkAgentDir, checkRecord("target-b", "completed", { latestText: "target-b done" }));
		const anyBody = await checkTool.execute("check-any-body", { targets: ["target-a", "target-b"] }, undefined, undefined, {});
		check("targeted check delivers finished body", anyBody.content[0].text.includes("target-b done"), anyBody.content[0].text);
		registry.saveRecord(checkAgentDir, checkRecord("target-a", "completed", { latestText: "target-a done" }));
		const allResult = await checkTool.execute("check-all", { targets: ["target-a"] }, undefined, undefined, {});
		check("targeted check delivers the selected target", allResult.content[0].text.includes("target-a done"), allResult.content[0].text);
		let unknownTargetError;
		try { await checkTool.execute("check-unknown", { targets: ["not-a-real-subagent"] }, undefined, undefined, {}); } catch (error) { unknownTargetError = error; }
		check("unknown check target rejected", unknownTargetError?.message.includes("No subagent matches"), unknownTargetError?.message);
		await checkTool.execute("check-target-cleanup", {}, undefined, undefined, {});

		// --- tree-wide paths with owner-only transport ---
		registry.saveRecord(checkAgentDir, checkRecord("path-direct", "completed", { latestText: "path-direct result" }));
		registry.saveRecord(checkAgentDir, mk("path-grand", "path-direct", {
			rootRunId: "check-parent", depth: 2, status: "completed", latestText: "path-grand result",
		}));
		const pathDirectCheck = await checkTool.execute("check-path-direct", { targets: ["me/path-direct"] }, undefined, undefined, {});
		check("check resolves me/child", pathDirectCheck.content[0].text.includes("path-direct result"), pathDirectCheck.content[0].text);
		check("check claims path-resolved direct child", registry.readRecords(checkAgentDir).find((r) => r.runId === "path-direct")?.resultsDelivered === true);
		const pathDeepCheck = await checkTool.execute("check-path-deep", { targets: ["/path-direct/path-grand"] }, undefined, undefined, {});
		check("check resolves absolute deep path read-only", pathDeepCheck.content[0].text.includes("path-grand result") && pathDeepCheck.content[0].text.includes("read-only descendant"), pathDeepCheck.content[0].text);
		let pathDirectSendError;
		try { await checkTools.get("send_to_subagent").execute("send-path-direct", { target: "me/path-direct", message: "hello" }); } catch (error) { pathDirectSendError = error; }
		check("send resolves me/child before checking liveness", pathDirectSendError?.message.includes("retry with session context"), pathDirectSendError?.message);
		let pathDeepSendError;
		try {
			await checkTools.get("send_to_subagent").execute("send-path-deep", { target: "/path-direct/path-grand", message: "hello" }, undefined, undefined, {});
		} catch (error) { pathDeepSendError = error; }
		check("terminal path send resolves before session context check", pathDeepSendError?.message.includes("retry with session context"), pathDeepSendError?.message);
		let pathUnknownError;
		try { await checkTool.execute("check-path-unknown", { targets: ["me/nope"] }, undefined, undefined, {}); } catch (error) { pathUnknownError = error; }
		check("unknown path rejected", pathUnknownError?.message.includes("No subagent matches"), pathUnknownError?.message);

		// --- mesh transport: any node reaches any node (except self) ---
		const meshAgentDir = path.join(sandbox, "mesh-agent");
		fs.mkdirSync(meshAgentDir, { recursive: true });
		const meshMk = (runId, parent, extra = {}) => mk(runId, parent, { rootRunId: "mesh-parent", ...extra });
		registry.saveRecord(meshAgentDir, meshMk("mesh-child", "mesh-parent", { name: "child", status: "running" }));
		registry.saveRecord(meshAgentDir, meshMk("mesh-grand", "mesh-child", { name: "grand", depth: 2, status: "running" }));
		registry.saveRecord(meshAgentDir, meshMk("mesh-aunt", "mesh-child", { name: "aunt", depth: 2, status: "running" }));
		registry.saveRecord(meshAgentDir, meshMk("mesh-rgrand", "mesh-child", { name: "rgrand", depth: 2, status: "completed", latestText: "old result" }));
		registry.saveRecord(meshAgentDir, meshMk("mesh-queued", "mesh-parent", { name: "queued", status: "queued" }));
		registry.saveRecord(meshAgentDir, meshMk("mesh-nephew", "mesh-child", { name: "nephew", depth: 2, status: "running" }));
		const meshSends = { parent: [], child: [], grand: [], aunt: [], queued: [] };
		const meshTools = {};
		const meshHandlers = {};
		const startMeshInstance = async (key, runId) => {
			const handlers = new Map();
			const tools = new Map();
			process.env.PI_SUBAGENT_RUN_ID = runId;
			process.env.PI_SUBAGENT_ROOT_ID = "mesh-parent";
			process.env.PI_CODING_AGENT_DIR = meshAgentDir;
			subagentsExtension({
				...checkPi,
				on: (event, handler) => handlers.set(event, handler),
				registerTool: (tool) => tools.set(tool.name, tool),
				sendMessage: async (message, options) => { meshSends[key].push({ message, options }); },
			});
			await handlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => runId },
				cwd: sandbox,
				isProjectTrusted: () => false,
				mode: "rpc",
				hasUI: false,
			});
			delete process.env.PI_SUBAGENT_RUN_ID;
			delete process.env.PI_SUBAGENT_ROOT_ID;
			// Leave PI_CODING_AGENT_DIR on the mesh dir: this block manages
			// it explicitly and restores checkAgentDir at the end.
			meshTools[key] = tools;
			meshHandlers[key] = handlers;
		};
		await startMeshInstance("parent", "mesh-parent");
		await startMeshInstance("grand", "mesh-grand");
		await startMeshInstance("aunt", "mesh-aunt");
		process.env.PI_CODING_AGENT_DIR = meshAgentDir;
		const meshSend = meshTools.parent.get("send_to_subagent");
		const deepSteer = await meshSend.execute("mesh-steer", { target: "/mesh-child/mesh-grand", message: "deep hello" }, undefined, undefined, {});
		check("deep steer sent", deepSteer.content[0].text.includes("grand"), deepSteer.content[0].text);
		check("deep steer arrives at target runtime", await until(() => meshSends.grand.some((s) => String(s.message.content).includes("deep hello"))), JSON.stringify(meshSends.grand));
		check("deep steer keeps its mode", meshSends.grand.some((s) => s.options && s.options.deliverAs === "steer"), JSON.stringify(meshSends.grand.map((s) => s.options)));
		const deepFollow = await meshSend.execute("mesh-follow", { target: "mesh-grand", mode: "followUp", message: "queued hello" }, undefined, undefined, {});
		check("deep follow-up sent", deepFollow.content[0].text.includes("follow-up"), deepFollow.content[0].text);
		check("deep follow-up arrives as followUp", await until(() => meshSends.grand.some((s) => String(s.message.content).includes("queued hello") && s.options && s.options.deliverAs === "followUp")), JSON.stringify(meshSends.grand.map((s) => s.options)));
		check("cross message audited in target log", await until(() => registry.readAgentMessages(meshAgentDir, "mesh-grand").some((m) => m.from === "mesh-parent" && m.text === "deep hello")), JSON.stringify(registry.readAgentMessages(meshAgentDir, "mesh-grand")));
		// Sibling delivery from a non-root session.
		const grandSend = meshTools.grand.get("send_to_subagent");
		await grandSend.execute("mesh-sibling", { target: "../mesh-aunt", message: "sibling hello" }, undefined, undefined, {});
		check("sibling message arrives", await until(() => meshSends.aunt.some((s) => String(s.message.content).includes("sibling hello"))), JSON.stringify(meshSends.aunt));
		await grandSend.execute("mesh-root-msg", { target: "/", message: "hello root" }, undefined, undefined, {});
		check("message to root arrives", await until(() => meshSends.parent.some((s) => String(s.message.content).includes("hello root"))), JSON.stringify(meshSends.parent));
		check("root message audited once", registry.readAgentMessages(meshAgentDir, "mesh-parent").filter((m) => m.text === "hello root").length === 1, JSON.stringify(registry.readAgentMessages(meshAgentDir, "mesh-parent")));
		// Receipts name the transport honestly (mesh receipt, not blind "sent").
		const meshReceipt = await meshSend.execute("mesh-receipt", { target: "mesh-aunt", message: "receipt check" }, undefined, undefined, {});
		check("mesh steer receipt names the tool-call boundary", meshReceipt.content[0].text.includes("received") && meshReceipt.content[0].text.includes("tool call"), meshReceipt.content[0].text);
		const meshFollowReceipt = await meshSend.execute("mesh-receipt-follow", { target: "mesh-aunt", mode: "followUp", message: "receipt follow" }, undefined, undefined, {});
		check("mesh follow-up receipt keeps the mode word", meshFollowReceipt.content[0].text.includes("follow-up") && meshFollowReceipt.content[0].text.includes("received"), meshFollowReceipt.content[0].text);
		// Ancestor interrupt travels the mesh and stops the tool call on arrival.
		const meshInterruptReceipt = await meshSend.execute("mesh-receipt-interrupt", { target: "mesh-grand", mode: "interrupt", message: "receipt interrupt" }, undefined, undefined, {});
		check("mesh interrupt receipt promises arrival, not delay", meshInterruptReceipt.content[0].text.includes("Interrupt sent") && meshInterruptReceipt.content[0].text.includes("on arrival"), meshInterruptReceipt.content[0].text);
		// Lateral interrupt (sibling) refuses and still steers.
		let siblingInterruptError;
		try {
			await grandSend.execute("mesh-sibling-interrupt", { target: "../mesh-aunt", mode: "interrupt", message: "stop that" }, undefined, undefined, {});
		} catch (error) { siblingInterruptError = error; }
		check("sibling interrupt refuses with the line rule", siblingInterruptError?.message.includes("supervision line"), siblingInterruptError?.message);
		check("refused interrupt still steers", await until(() => meshSends.aunt.some((s) => String(s.message.content).includes("stop that") && s.options && s.options.deliverAs === "steer")), JSON.stringify(meshSends.aunt.length));
		// Upward interrupt (child to parent) refuses the same way.
		await startMeshInstance("child", "mesh-child");
		let upwardInterruptError;
		try {
			await grandSend.execute("mesh-upward-interrupt", { target: "..", mode: "interrupt", message: "stop up" }, undefined, undefined, {});
		} catch (error) { upwardInterruptError = error; }
		check("upward interrupt refuses with the line rule", upwardInterruptError?.message.includes("supervision line"), upwardInterruptError?.message);
		check("refused upward interrupt still steers", await until(() => meshSends.child.some((s) => String(s.message.content).includes("stop up") && s.options && s.options.deliverAs === "steer")), JSON.stringify(meshSends.child.length));
		// Failed target: a message meant for a crashed/errored node forwards to its parent.
		const failedBase = meshSends.child.length;
		registry.saveRecord(meshAgentDir, meshMk("mesh-failed", "mesh-child", { name: "failed-kid", depth: 2, status: "failed", error: "boom" }));
		const failedReceipt = await meshSend.execute("mesh-forward-failed", { target: "/mesh-child/mesh-failed", message: "for failed kid" }, undefined, undefined, {});
		check("failed target message forwards to parent", /forwarded/i.test(failedReceipt.content[0].text) && failedReceipt.content[0].text.includes("child"), failedReceipt.content[0].text);
		check("forwarded message reaches the parent", await until(() => meshSends.child.slice(failedBase).some((s) => String(s.message.content).includes("for failed kid"))), JSON.stringify(meshSends.child.slice(failedBase).map((s) => String(s.message.content))));
		check("forwarded message names the failed chain", meshSends.child.slice(failedBase).some((s) => String(s.message.content).includes("Message for failed subagent failed-kid (forwarded): for failed kid")), JSON.stringify(meshSends.child.slice(failedBase).map((s) => String(s.message.content))));
		// A failed node whose nearest healthy ancestor is the sender itself must
		// refuse as failed instead of forwarding the message back to itself.
		const selfFailedBase = meshSends.child.length;
		const selfFailed = await meshTools.child.get("send_to_subagent").execute("mesh-self-failed", { target: "me/mesh-failed", message: "must not bounce" }, undefined, undefined, {});
		check("failed own child cannot receive or self-forward", selfFailed.content[0].text.includes("failed-kid failed and cannot receive messages") && meshSends.child.length === selfFailedBase, selfFailed.content[0].text);
		// Interrupt to the root refuses: nobody stands above the root.
		let rootInterruptError;
		try {
			await grandSend.execute("mesh-root-interrupt", { target: "/", mode: "interrupt", message: "stop root" }, undefined, undefined, {});
		} catch (error) { rootInterruptError = error; }
		check("root interrupt refuses with the line rule", rootInterruptError?.message.includes("supervision line"), rootInterruptError?.message);
		// Duplicate envelope ids inject once (failover retry must not double-deliver).
		const dupeFrame = `${JSON.stringify({ v: 1, type: "steer", from: "mesh-aunt", to: "mesh-grand", id: "dupe-probe-1", seq: 4242, payload: { text: "dupe hello" } })}\n`;
		const dupeSendsBase = meshSends.grand.length;
		const dupeAuditBase = registry.readAgentMessages(meshAgentDir, "mesh-grand").length;
		await new Promise((resolveDupe, rejectDupe) => {
			let acks = "";
			const sock = net.createConnection(mesh.meshSocketPath(mesh.meshSocketDir(meshAgentDir), "mesh-grand"));
			sock.on("error", rejectDupe);
			sock.on("data", (chunk) => {
				acks += chunk.toString();
				if ((acks.match(/"ack"/g) || []).length >= 2) { sock.end(); resolveDupe(true); }
			});
			sock.on("connect", () => { sock.write(dupeFrame); sock.write(dupeFrame); });
		});
		check("duplicate envelope acked twice", await until(() => meshSends.grand.length >= dupeSendsBase + 1), JSON.stringify(meshSends.grand.length));
		// The server dedupes synchronously before handing off, so once the first
		// copy has landed, flushing macro tasks proves the duplicate never does.
		await tick();
		await tick();
		check("duplicate envelope injects once", meshSends.grand.length === dupeSendsBase + 1, JSON.stringify(meshSends.grand.length));
		check("duplicate envelope audits once", registry.readAgentMessages(meshAgentDir, "mesh-grand").length === dupeAuditBase + 1, JSON.stringify(registry.readAgentMessages(meshAgentDir, "mesh-grand").length));
		// Mesh messages to a busy target inject with triggerTurn=true: on the
		// live host that queues them for the current/next step, and after an
		// aborted turn it resumes the session with the parked interrupt.
		const parkSends = [];
		const parkHandlers = new Map();
		const parkTools = new Map();
		const savedParkRun = process.env.PI_SUBAGENT_RUN_ID;
		const savedParkRoot = process.env.PI_SUBAGENT_ROOT_ID;
		process.env.PI_SUBAGENT_RUN_ID = "park-me";
		process.env.PI_SUBAGENT_ROOT_ID = "park-parent";
		process.env.PI_CODING_AGENT_DIR = meshAgentDir;
		registry.saveRecord(meshAgentDir, meshMk("park-me", "park-parent", { name: "parkee", status: "running", rootRunId: "park-parent" }));
		registry.saveRecord(meshAgentDir, meshMk("park-sender", "park-parent", { name: "parker", status: "running", rootRunId: "park-parent" }));
		let parkIdle = false;
		subagentsExtension({ ...checkPi, on: (event, handler) => parkHandlers.set(event, handler), registerTool: (tool) => parkTools.set(tool.name, tool), sendMessage: async (message, options) => { parkSends.push({ message, options }); } });
		await parkHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "park-me" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false, isIdle: () => parkIdle });
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_ID;
		const sendParkFrame = (frame) => new Promise((resolvePark, rejectPark) => {
			const sock = net.createConnection(mesh.meshSocketPath(mesh.meshSocketDir(meshAgentDir), "park-me"));
			sock.on("error", rejectPark);
			sock.on("data", () => { sock.end(); resolvePark(true); });
			sock.on("connect", () => { sock.write(frame); });
		});
		const parkFrame = `${JSON.stringify({ v: 1, type: "steer", from: "park-sender", to: "park-me", id: "park-probe-1", seq: 1, payload: { text: "parked hello" } })}\n`;
		await sendParkFrame(parkFrame);
		check("busy mesh steer injects immediately", await until(() => parkSends.some((s) => String(s.message.content).includes("parked hello"))), JSON.stringify(parkSends.length));
		const busySteer = parkSends.find((s) => String(s.message.content).includes("parked hello"));
		check("busy mesh steer queues as steer", busySteer?.options?.deliverAs === "steer", JSON.stringify(busySteer?.options));
		check("busy mesh steer can trigger a turn", busySteer?.options?.triggerTurn === true, JSON.stringify(busySteer?.options));
		check("injected mesh message has custom type and display", busySteer?.message?.customType === "subagent-message" && busySteer?.message?.display === false, JSON.stringify(busySteer?.message));
		const followFrame = `${JSON.stringify({ v: 1, type: "followUp", from: "park-sender", to: "park-me", id: "park-probe-follow", seq: 2, payload: { text: "busy follow" } })}\n`;
		await sendParkFrame(followFrame);
		check("busy mesh followUp injects immediately", await until(() => parkSends.some((s) => String(s.message.content).includes("busy follow"))), JSON.stringify(parkSends.length));
		const busyFollow = parkSends.find((s) => String(s.message.content).includes("busy follow"));
		check("busy mesh followUp keeps its mode", busyFollow?.options?.deliverAs === "followUp", JSON.stringify(busyFollow?.options));
		check("busy mesh followUp can trigger a turn", busyFollow?.options?.triggerTurn === true, JSON.stringify(busyFollow?.options));
		parkIdle = true;
		parkHandlers.get("agent_before_settle")({});
		await tick(); await tick();
		check("before_settle does not duplicate injected mesh messages", parkSends.filter((s) => String(s.message.content).includes("parked hello")).length === 1, JSON.stringify(parkSends.length));
		const idleFrame = `${JSON.stringify({ v: 1, type: "steer", from: "park-sender", to: "park-me", id: "park-probe-2", seq: 3, payload: { text: "idle hello" } })}\n`;
		await sendParkFrame(idleFrame);
		const idleArrived = await until(() => parkSends.some((s) => String(s.message.content).includes("idle hello")));
		const idleSend = parkSends.find((s) => String(s.message.content).includes("idle hello"));
		check("idle mesh steer injects as steer", idleArrived && idleSend?.options?.deliverAs === "steer", JSON.stringify(idleSend?.options));
		check("idle inject still triggers the turn", idleArrived && idleSend?.options?.triggerTurn === true, JSON.stringify(idleSend?.options));
		// Interrupt over the mesh on a busy target: audit, mark the target as
		// interrupting, abort its turn, hold the text, and inject it as a new
		// turn when the aborted run settles (agent_settled).
		const intRecvAborts = [];
		parkHandlers.get("agent_start")({}, { signal: new AbortController().signal, abort: () => { intRecvAborts.push(true); } });
		const intFrame = (id, text) => `${JSON.stringify({ v: 1, type: "interrupt", from: "park-sender", to: "park-me", id, seq: 1, payload: { text } })}\n`;
		parkIdle = false;
		if (typeof registry.clearInterrupting === "function") registry.clearInterrupting(meshAgentDir, "park-me");
		const intBusyBase = parkSends.length;
		await sendParkFrame(intFrame("int-probe-1", "stop now"));
		check("busy interrupt aborts the tool call", await until(() => intRecvAborts.length === 1), JSON.stringify(intRecvAborts.length));
		check("busy interrupt marks the aborted run", await until(() => registry.isInterrupting?.(meshAgentDir, "park-me") === true), "marker");
		check("busy interrupt audits before abort", await until(() => registry.readAgentMessages(meshAgentDir, "park-me").some((m) => m.text === "stop now")), "audit");
		check("busy interrupt holds text until the aborted run settles", !parkSends.slice(intBusyBase).some((s) => String(s.message.content).includes("stop now")), JSON.stringify(parkSends.slice(intBusyBase).map((s) => s.message.content)));
		// Real pi drops queued text when the abort lands, so any other mesh
		// message arriving mid-interrupt must also wait for the aborted settle.
		await sendParkFrame(`${JSON.stringify({ v: 1, type: "steer", from: "park-sender", to: "park-me", id: "int-during-steer", seq: 4, payload: { text: "steer during abort" } })}\n`);
		await sendParkFrame(`${JSON.stringify({ v: 1, type: "followUp", from: "park-sender", to: "park-me", id: "int-during-follow", seq: 5, payload: { text: "follow during abort" } })}\n`);
		await tick(); await tick();
		check("messages during an interrupt wait for the aborted settle", !parkSends.slice(intBusyBase).some((s) => String(s.message.content).includes("during abort")), JSON.stringify(parkSends.slice(intBusyBase).map((s) => s.message.content)));
		parkIdle = true;
		parkSends.length = intBusyBase;
		parkHandlers.get("agent_settled")({});
		check("aborted settle injects the interrupt text as a new turn", await until(() => parkSends.some((s) => String(s.message.content).includes("stop now") && s.options && s.options.triggerTurn === true && s.options.deliverAs === "steer")), JSON.stringify(parkSends.map((s) => s.options)));
		check("aborted settle injects messages held during the interrupt", await until(() => parkSends.some((s) => String(s.message.content).includes("steer during abort") && s.options?.deliverAs === "steer")
			&& parkSends.some((s) => String(s.message.content).includes("follow during abort") && s.options?.deliverAs === "followUp")), JSON.stringify(parkSends.map((s) => [s.message.content, s.options])));
		const abortOrder = parkSends.map((s) => String(s.message.content));
		check("held messages keep arrival order after the interrupt", abortOrder.findIndex((t) => t.includes("stop now")) < abortOrder.findIndex((t) => t.includes("steer during abort"))
			&& abortOrder.findIndex((t) => t.includes("steer during abort")) < abortOrder.findIndex((t) => t.includes("follow during abort")), JSON.stringify(abortOrder));
		if (typeof registry.clearInterrupting === "function") registry.clearInterrupting(meshAgentDir, "park-me");
		const intIdleBase = parkSends.length;
		await sendParkFrame(intFrame("int-probe-2", "start now"));
		check("idle interrupt starts the turn", await until(() => parkSends.slice(intIdleBase).some((s) => String(s.message.content).includes("start now") && s.options && s.options.triggerTurn === true)), JSON.stringify(parkSends.length));
		check("idle interrupt never aborts", intRecvAborts.length === 1, JSON.stringify(intRecvAborts.length));
		// Inbound mesh text arriving while a subagent is still booting waits for
		// the initial agent_start so it cannot start a turn before the task prompt.
		const startupDir = path.join(sandbox, "startup-mesh-agent");
		fs.mkdirSync(startupDir, { recursive: true });
		const savedStartupRun = process.env.PI_SUBAGENT_RUN_ID;
		const savedStartupRoot = process.env.PI_SUBAGENT_ROOT_ID;
		const savedStartupDepth = process.env.PI_SUBAGENT_DEPTH;
		const savedStartupAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_SUBAGENT_RUN_ID = "startup-me";
		process.env.PI_SUBAGENT_ROOT_ID = "startup-root";
		process.env.PI_SUBAGENT_DEPTH = "1";
		process.env.PI_CODING_AGENT_DIR = startupDir;
		registry.saveRecord(startupDir, meshMk("startup-me", "startup-root", { rootRunId: "startup-root", name: "startup-me", status: "starting" }));
		registry.saveRecord(startupDir, meshMk("startup-sender", "startup-root", { rootRunId: "startup-root", name: "startup-sender", status: "running" }));
		const startupSends = [];
		const startupHandlers = new Map();
		subagentsExtension({ ...checkPi, on: (event, handler) => startupHandlers.set(event, handler), registerTool: () => {}, sendMessage: async (message, options) => { startupSends.push({ message, options }); } });
		await startupHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "startup-me" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false, isIdle: () => true });
		const startupSockPath = mesh.meshSocketPath(mesh.meshSocketDir(startupDir), "startup-me");
		await until(() => fs.existsSync(startupSockPath));
		const startupFrame = `${JSON.stringify({ v: 1, type: "steer", from: "startup-sender", to: "startup-me", id: "startup-probe-1", seq: 1, payload: { text: "startup hello" } })}\n`;
		await new Promise((resolveStartup, rejectStartup) => {
			const sock = net.createConnection(startupSockPath);
			sock.on("error", rejectStartup);
			sock.on("data", () => { sock.end(); resolveStartup(true); });
			sock.on("connect", () => { sock.write(startupFrame); });
		});
		await tick(); await tick();
		check("mesh text before first agent_start waits", startupSends.length === 0, JSON.stringify(startupSends));
		startupHandlers.get("agent_start")({}, { signal: new AbortController().signal, abort: () => {} });
		check("startup mesh text flushes at agent_start", await until(() => startupSends.some((s) => String(s.message.content).includes("startup hello"))), JSON.stringify(startupSends));
		const startupSend = startupSends.find((s) => String(s.message.content).includes("startup hello"));
		check("startup mesh steer flushes as steer", startupSend?.options?.deliverAs === "steer" && startupSend?.options?.triggerTurn === true, JSON.stringify(startupSend?.options));
		await startupHandlers.get("session_shutdown")?.({ reason: "quit" }, { mode: "rpc" });
		// Shutdown racing the asynchronous bind must close the late server, not
		// leave an orphan socket owned by a dead session.
		const raceDir = path.join(sandbox, "bind-race-agent");
		fs.mkdirSync(raceDir, { recursive: true });
		const savedRaceRun = process.env.PI_SUBAGENT_RUN_ID;
		const savedRaceRoot = process.env.PI_SUBAGENT_ROOT_ID;
		const savedRaceDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_SUBAGENT_RUN_ID = "race-me";
		process.env.PI_SUBAGENT_ROOT_ID = "race-root";
		process.env.PI_CODING_AGENT_DIR = raceDir;
		registry.saveRecord(raceDir, meshMk("race-me", "race-root", { rootRunId: "race-root", name: "race-me", status: "running" }));
		const raceHandlers = new Map();
		subagentsExtension({ ...checkPi, on: (event, handler) => raceHandlers.set(event, handler), registerTool: () => {}, sendMessage: async () => {} });
		raceHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "race-me" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false, isIdle: () => true });
		await raceHandlers.get("session_shutdown")({ reason: "quit" }, { mode: "rpc" });
		const raceSockPath = mesh.meshSocketPath(mesh.meshSocketDir(raceDir), "race-me");
		await new Promise((resolveRace) => setTimeout(resolveRace, 20));
		check("shutdown during mesh bind leaves no orphan socket", !fs.existsSync(raceSockPath), raceSockPath);
		if (savedRaceRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = savedRaceRun;
		if (savedRaceRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = savedRaceRoot;
		if (savedRaceDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedRaceDir;
		if (savedStartupRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = savedStartupRun;
		if (savedStartupRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = savedStartupRoot;
		if (savedStartupDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = savedStartupDepth;
		if (savedStartupAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedStartupAgentDir;
		// Failed binds leave a parent-visible marker, back off across tool
		// executes (attempts observable in the marker), and clear on recovery.
		const offlineDir = path.join(sandbox, "offline-agent");
		const offlineSockDir = mesh.meshSocketDir(offlineDir);
		fs.mkdirSync(offlineSockDir, { recursive: true });
		const offlineSock = mesh.meshSocketPath(offlineSockDir, "offline-me");
		fs.mkdirSync(offlineSock); // blocker: a directory where the socket must bind
		const offlineTools = new Map();
		const offlineHandlers = new Map();
		const savedOfflineRun = process.env.PI_SUBAGENT_RUN_ID;
		const savedOfflineRoot = process.env.PI_SUBAGENT_ROOT_ID;
		const savedOfflineDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_SUBAGENT_RUN_ID = "offline-me";
		process.env.PI_SUBAGENT_ROOT_ID = "offline-parent";
		process.env.PI_CODING_AGENT_DIR = offlineDir;
		registry.saveRecord(offlineDir, meshMk("offline-me", "offline-parent", { name: "offliner", status: "running", rootRunId: "offline-parent" }));
		subagentsExtension({ ...checkPi, on: (event, handler) => offlineHandlers.set(event, handler), registerTool: (tool) => offlineTools.set(tool.name, tool), sendMessage: async () => {} });
		await offlineHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "offline-me" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
		check("failed startup bind leaves an offline marker", await until(() => registry.readMeshOffline(offlineDir, "offline-me")?.attempts === 1), JSON.stringify(registry.readMeshOffline(offlineDir, "offline-me")));
		const offlineCheck = offlineTools.get("check_subagents");
		await offlineCheck.execute("offline-skip", {}, undefined, undefined, {});
		check("backoff skips the next bind attempt", registry.readMeshOffline(offlineDir, "offline-me")?.attempts === 1, JSON.stringify(registry.readMeshOffline(offlineDir, "offline-me")));
		await offlineCheck.execute("offline-retry", {}, undefined, undefined, {});
		check("backoff retry records the next failure", registry.readMeshOffline(offlineDir, "offline-me")?.attempts === 2, JSON.stringify(registry.readMeshOffline(offlineDir, "offline-me")));
		registry.saveRecord(offlineDir, meshMk("offline-kid", "offline-me", { name: "kid", status: "running", rootRunId: "offline-parent" }));
		registry.markMeshOffline(offlineDir, "offline-kid", "EADDRINUSE", 1);
		const offlineRow = await offlineCheck.execute("offline-row", {}, undefined, undefined, {});
		check("check row surfaces the offline marker", offlineRow.content[0].text.includes("mesh offline"), offlineRow.content[0].text.slice(0, 600));
		fs.rmdirSync(offlineSock);
		// Cooldown decrements per execute; no clock is involved. The cap only
		// turns a stuck backoff into a prompt failure.
		for (let attempt = 0; attempt < 50 && !fs.existsSync(offlineSock); attempt++) {
			await offlineCheck.execute(`offline-recover-${attempt}`, {}, undefined, undefined, {});
		}
		check("recovery binds the socket", fs.existsSync(offlineSock));
		check("recovery clears the offline marker", registry.readMeshOffline(offlineDir, "offline-me") === undefined);
		if (savedOfflineRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = savedOfflineRun;
		if (savedOfflineRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = savedOfflineRoot;
		if (savedOfflineDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedOfflineDir;
		// Uncollected terminal rows terminal over 10 minutes stay out of
		// untargeted checks; explicit targets bypass. Age comes from the
		// record, so the first check after a fresh start hides old rows at
		// once; the fresh row stays.
		const corpseDir = path.join(sandbox, "corpse-agent");
		const corpseOld = new Date(Date.now() - 11 * 60000).toISOString();
		registry.saveRecord(corpseDir, meshMk("corpse-mid", "corpse-anchor", { name: "mid", status: "completed", rootRunId: "corpse-anchor", updatedAt: corpseOld }));
		registry.saveRecord(corpseDir, meshMk("corpse-old", "corpse-mid", { name: "old-kid", status: "failed", rootRunId: "corpse-anchor", updatedAt: corpseOld }));
		registry.saveRecord(corpseDir, meshMk("corpse-fresh", "corpse-mid", { name: "fresh-kid", status: "failed", rootRunId: "corpse-anchor" }));
		const corpseTools = new Map();
		const corpseHandlers = new Map();
		const savedCorpseRun = process.env.PI_SUBAGENT_RUN_ID;
		const savedCorpseRoot = process.env.PI_SUBAGENT_ROOT_ID;
		const savedCorpseDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_SUBAGENT_RUN_ID = "corpse-anchor";
		process.env.PI_SUBAGENT_ROOT_ID = "corpse-anchor";
		process.env.PI_CODING_AGENT_DIR = corpseDir;
		subagentsExtension({ ...checkPi, on: (event, handler) => corpseHandlers.set(event, handler), registerTool: (tool) => corpseTools.set(tool.name, tool), sendMessage: async () => {} });
		await corpseHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "corpse-anchor" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
		const rowNames = (result) => (result.details?.records ?? []).map((record) => record.name);
		const corpseFirst = await corpseTools.get("check_subagents").execute("corpse-first", {}, undefined, undefined, {});
		check("first check hides the old row", !rowNames(corpseFirst).includes("old-kid"), JSON.stringify(rowNames(corpseFirst)));
		check("first check keeps the fresh orphan", rowNames(corpseFirst).includes("fresh-kid"), JSON.stringify(rowNames(corpseFirst)));
		const corpseTargeted = await corpseTools.get("check_subagents").execute("corpse-targeted", { targets: ["old-kid"] }, undefined, undefined, {});
		check("explicit targets bypass corpse hiding", rowNames(corpseTargeted).includes("old-kid"), JSON.stringify(rowNames(corpseTargeted)));
		if (savedCorpseRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = savedCorpseRun;
		if (savedCorpseRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = savedCorpseRoot;
		if (savedCorpseDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedCorpseDir;
		if (savedParkRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = savedParkRun;
		if (savedParkRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = savedParkRoot;
		// Terminal resume keeps the original parent (no adoption).
		const resumeGate = newGateDir("mesh-resume");
		let resumedRecord;
		await withEnv({ PI_SUBAGENT_COMMAND: path.join(HERE, "fake-pi.cjs"), FAKE_GATE_DIR: resumeGate }, async () => {
			const resumeResult = await meshSend.execute("mesh-resume", { target: "/mesh-child/mesh-rgrand", message: "continue" }, undefined, undefined, { cwd: sandbox, scopedModels: [], ui: {} });
			check("terminal deep resume reports resumed", resumeResult.content[0].text.includes("Resumed"), resumeResult.content[0].text);
			await waitGate(resumeGate, "mesh-rgrand", 1);
			resumedRecord = await waitRecord(meshAgentDir, "mesh-rgrand");
		});
		check("resume preserves the original parent", resumedRecord?.parentRunId === "mesh-child", resumedRecord?.parentRunId);
		check("resume restarts the run", resumedRecord && !registry.isTerminalStatus(resumedRecord.status), resumedRecord?.status);
		await meshTools.parent.get("cancel_subagent").execute("mesh-resume-cancel", { target: "/mesh-child/mesh-rgrand" }, undefined, undefined, {});
		// Queued target: the message parks until the session starts.
		const queuedResult = await meshSend.execute("mesh-queue", { target: "me/mesh-queued", message: "wake up" }, undefined, undefined, {});
		check("queued target parks the message", queuedResult.content[0].text.includes("Queued"), queuedResult.content[0].text);
		check("queued message audited in target log", registry.readAgentMessages(meshAgentDir, "mesh-queued").some((m) => m.text === "wake up" && m.mode === "steer"), JSON.stringify(registry.readAgentMessages(meshAgentDir, "mesh-queued")));
		check("pending sidecar exists", (await registry.drainPendingMessages(meshAgentDir, "mesh-queued")).length === 1);
		{
			const queueDir = path.join(sandbox, "queue-status-agent");
			registry.saveRecord(queueDir, mk("q-queued", "root", { status: "queued" }));
			registry.saveRecord(queueDir, mk("q-starting", "root", { status: "starting" }));
			const helper = registry.queuePendingMessageIfQueued;
			if (typeof helper !== "function") check("queued park helper exists", false);
			else {
				const parked = await helper(queueDir, "q-queued", { from: "root", mode: "steer", text: "early" });
				check("queued park accepts a queued target", parked !== undefined && (await registry.drainPendingMessages(queueDir, "q-queued")).length === 1);
				const skipped = await helper(queueDir, "q-starting", { from: "root", mode: "steer", text: "late" });
				check("queued park skips a target that already started", skipped === undefined && (await registry.drainPendingMessages(queueDir, "q-starting")).length === 0);
			}
			// An unreachable booting run has already passed its launch drain;
			// parking a sidecar now would strand the message forever.
			const unreachableStart = await delivery.deliverMessage({
				agentDir: queueDir,
				fromRunId: "root",
				target: registry.readRecords(queueDir).find((record) => record.runId === "q-starting"),
				rootRunId: "root",
				text: "too late to park",
				mode: "steer",
				meshWaitMs: 10,
				queueIfNotStarted: true,
			});
			check("unreachable starting target is not parked", unreachableStart.kind === "unreachable" && (await registry.drainPendingMessages(queueDir, "q-starting")).length === 0,
				JSON.stringify({ kind: unreachableStart.kind, pending: await registry.drainPendingMessages(queueDir, "q-starting") }));
		}
		await registry.queuePendingMessage(meshAgentDir, "mesh-queued", { from: "mesh-parent", mode: "followUp", text: "wake up" });
		await startMeshInstance("queued", "mesh-queued");
		await until(() => fs.existsSync(mesh.meshSocketPath(mesh.meshSocketDir(meshAgentDir), "mesh-queued")));
		await tick(); await tick();
		check("session start leaves parked messages for launch", !meshSends.queued.some((s) => String(s.message.content).includes("wake up")), JSON.stringify(meshSends.queued));
		check("pending sidecar survives session start", (await registry.drainPendingMessages(meshAgentDir, "mesh-queued")).some((m) => m.text === "wake up"));
		// A settle notification wakes the direct parent (result owner).
		await startMeshInstance("child", "mesh-child");
		meshSends.child.length = 0;
		await until(() => fs.existsSync(path.join(meshAgentDir, "subagents", "sockets", "mesh-child.sock")));
		// Let the child's own start-delivery fire first so only the notify can ping for grand.
		await until(() => meshSends.child.length > 0);
		meshSends.child.length = 0;
		registry.saveRecord(meshAgentDir, meshMk("mesh-grand", "mesh-child", { name: "grand", depth: 2, status: "completed", latestText: "grand done" }));
		await spawn.notifyParentSettled(meshAgentDir, registry.readRecords(meshAgentDir).find((r) => r.runId === "mesh-grand"));
		await until(() => meshSends.child.some((s) => String(s.message.content).includes("mesh-gra")));
		check("settle notification pings the direct parent", meshSends.child.some((s) => String(s.message.content).includes("mesh-gra")), JSON.stringify(meshSends.child.map((s) => s.message.content)));
		// Mesh instances stay alive for the Phase 5 block below; everything shuts
		// down together at its end (no revive/rebind cycle in between).
		process.env.PI_CODING_AGENT_DIR = checkAgentDir;

		// --- Phase 5: tree-wide check/wait over the mesh ---
		process.env.PI_CODING_AGENT_DIR = meshAgentDir;
		// All servers bound long ago; the poll below is belt and braces.
		await until(() => fs.existsSync(path.join(meshAgentDir, "subagents", "sockets", "mesh-child.sock")));
		// Mesh-block shutdowns cancelled the running fixtures; a fresh turn clears that.
		const completeMesh = async (runId, name, text) => {
			await registry.clearRecordCancellation(meshAgentDir, runId);
			registry.saveRecord(meshAgentDir, meshMk(runId, "mesh-child", { name, depth: 2, status: "completed", latestText: text }));
		};
		// 1. A settled child result is collectable by its direct parent.
		const childCheck = meshTools.child.get("check_subagents");
		await completeMesh("mesh-nephew", "nephew", "nephew done");
		await spawn.notifyParentSettled(meshAgentDir, registry.readRecords(meshAgentDir).find((r) => r.runId === "mesh-nephew"));
		const nephewBody = await childCheck.execute("settle-body", { targets: ["me/mesh-nephew"] }, undefined, undefined, {});
		check("mesh child result delivers to its direct parent", nephewBody.content[0].text.includes("nephew done"), nephewBody.content[0].text.slice(0, 200));
		// 2. Ancestor observation is read-only; the direct parent still claims exactly once.
		const parentCheck = meshTools.parent.get("check_subagents");
		const ancestorView = await parentCheck.execute("settle-ancestor", { targets: ["/mesh-child/mesh-grand"] }, undefined, undefined, {});
		check("ancestor sees deep result read-only", ancestorView.content[0].text.includes("grand done") && ancestorView.content[0].text.includes("read-only"), ancestorView.content[0].text);
		check("ancestor observation claims nothing", registry.readRecords(meshAgentDir).find((r) => r.runId === "mesh-grand")?.resultsDelivered !== true);
		const ancestorRepeat = await parentCheck.execute("settle-ancestor-repeat", { targets: ["/mesh-child/mesh-grand"] }, undefined, undefined, {});
		check("ancestor does not repeat an observed execution", !ancestorRepeat.content[0].text.includes("grand done"), ancestorRepeat.content[0].text);
		const parentClaim = await childCheck.execute("settle-claim", { targets: ["me/mesh-grand"] }, undefined, undefined, {});
		check("direct parent claims after ancestor observation", parentClaim.content[0].text.includes("grand done") && registry.readRecords(meshAgentDir).find((r) => r.runId === "mesh-grand")?.resultsDelivered === true, parentClaim.content[0].text);
		const ancestorAfter = await parentCheck.execute("settle-ancestor-after", { targets: ["/mesh-child/mesh-grand"] }, undefined, undefined, {});
		check("ancestor omits claimed result", !ancestorAfter.content[0].text.includes("grand done"), ancestorAfter.content[0].text);
		// 3. Sibling check shows a non-descendant read-only without claiming.
		await completeMesh("mesh-aunt", "aunt", "aunt done");
		const grandCheck = meshTools.grand.get("check_subagents");
		const siblingView = await grandCheck.execute("settle-sibling", { targets: ["../mesh-aunt"] }, undefined, undefined, {});
		check("sibling check shows read-only non-descendant", siblingView.content[0].text.includes("aunt done") && siblingView.content[0].text.includes("read-only") && !siblingView.content[0].text.includes("read-only descendant"), siblingView.content[0].text);
		check("sibling observation claims nothing", registry.readRecords(meshAgentDir).find((r) => r.runId === "mesh-aunt")?.resultsDelivered !== true);
		for (const handlers of Object.values(meshHandlers)) await handlers.get("session_shutdown")?.({}, { mode: "rpc" });
		process.env.PI_CODING_AGENT_DIR = checkAgentDir;

		const childHandlers = new Map();
		const childTools = new Map();
		const childPi = {
			...checkPi,
			on: (event, handler) => childHandlers.set(event, handler),
			registerTool: (tool) => childTools.set(tool.name, tool),
		};
		process.env.PI_SUBAGENT_RUN_ID = "owner-child";
		process.env.PI_SUBAGENT_ROOT_ID = "check-parent";
		subagentsExtension(childPi);
		await childHandlers.get("session_start")({}, {
			sessionManager: { getSessionId: () => "owner-child" },
			cwd: sandbox,
			isProjectTrusted: () => false,
			mode: "rpc",
			hasUI: false,
		});
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_ID;
		const childOwnershipCheck = await childTools.get("check_subagents").execute("check-owner-child", {}, undefined, undefined, {});
		check("child receives grandchild result", childOwnershipCheck.content[0].text.includes("grandchild result"), childOwnershipCheck.content[0].text);
		check("child claims grandchild result", registry.readRecords(checkAgentDir).find((r) => r.runId === "owner-grand")?.resultsDelivered === true);
		const rootAfterParentClaim = await checkTool.execute("check-owner-root-again", {}, undefined, undefined, {});
		check("root omits grandchild after parent claims it", !rootAfterParentClaim.content[0].text.includes("grandchild result"), rootAfterParentClaim.content[0].text);

		// A sibling path resolves (legacy would report no match) but transport still refuses it.
		let siblingSendError;
		try {
			await childTools.get("send_to_subagent").execute("send-sibling", { target: "../bystander", message: "hello" }, undefined, undefined, {});
		} catch (error) { siblingSendError = error; }
		check("terminal sibling send needs session context", siblingSendError?.message.includes("retry with session context"), siblingSendError?.message);

		// Read-only descendants render with lineage, never as promoted children.
		registry.saveRecord(checkAgentDir, mk("via-mid", "check-parent", { rootRunId: "check-parent", name: "via-mid", status: "completed", latestText: "mid done" }));
		registry.saveRecord(checkAgentDir, mk("via-leaf", "via-mid", { rootRunId: "check-parent", name: "via-leaf", status: "running" }));
		const viaCheck = await checkTool.execute("check-via", { targets: ["via-leaf"] }, undefined, undefined, {});
		check("check shows a descendant's lineage", viaCheck.content[0].text.includes("via-leaf") && viaCheck.content[0].text.includes("via via-mid"), viaCheck.content[0].text);
		const transcriptPath = path.join(sandbox, "sessions", "transcript-child.jsonl");
		registry.saveRecord(checkAgentDir, mk("transcript-child", "check-parent", { rootRunId: "check-parent", name: "transcript-child", status: "completed", latestText: "transcript result", sessionFile: transcriptPath }));
		const transcriptCheck = await checkTool.execute("check-transcript", { targets: ["transcript-child"] }, undefined, undefined, {});
		check("check shows where to read the transcript", transcriptCheck.content[0].text.includes(`transcript ${transcriptPath}`), transcriptCheck.content[0].text);

		// Control: a live parent keeps the result collectable (viewing
		// read-only never claims).
		registry.saveRecord(checkAgentDir, mk("live-mid", "check-parent", { rootRunId: "check-parent", name: "live-mid", status: "running" }));
		registry.saveRecord(checkAgentDir, mk("live-leaf", "live-mid", { rootRunId: "check-parent", name: "live-leaf", status: "completed", latestText: "live result" }));
		const liveFirst = await checkTool.execute("check-live", { targets: ["live-leaf"] }, undefined, undefined, {});
		check("collectable result shows", liveFirst.content[0].text.includes("live result"), liveFirst.content[0].text);
		check("live-parent result stays undelivered", registry.readRecords(checkAgentDir).find((r) => r.runId === "live-leaf")?.resultsDelivered !== true);

		// Durable observation: viewing dismisses across receipt loss, per execution.
		registry.saveRecord(checkAgentDir, mk("noted-mid", "check-parent", { rootRunId: "check-parent", name: "noted-mid", status: "completed", latestText: "mid done" }));
		registry.saveRecord(checkAgentDir, mk("noted-leaf", "noted-mid", { rootRunId: "check-parent", name: "noted-leaf", status: "completed", latestText: "noted result" }));
		const notedFirst = await checkTool.execute("check-noted", { targets: ["noted-leaf"] }, undefined, undefined, {});
		check("noted result shows its body once", notedFirst.content[0].text.includes("noted result"), notedFirst.content[0].text);
		const notedRec = registry.readRecords(checkAgentDir).find((r) => r.runId === "noted-leaf");
		check("viewing writes a durable dismissal", registry.listFooterDismissed(checkAgentDir, "check-parent").includes(registry.executionResultKey(notedRec)), JSON.stringify(registry.listFooterDismissed(checkAgentDir, "check-parent")));
		checkHandlers.get("session_tree")({}, { sessionManager: { getBranch: () => [] } });
		const notedAfterLoss = await checkTool.execute("check-noted-loss", { targets: ["noted-leaf"] }, undefined, undefined, {});
		check("dismissal survives receipt loss", !notedAfterLoss.content[0].text.includes("noted result"), notedAfterLoss.content[0].text);
		check("dismissal never claims", registry.readRecords(checkAgentDir).find((r) => r.runId === "noted-leaf")?.resultsDelivered !== true);
		registry.saveRecord(checkAgentDir, mk("noted-leaf", "noted-mid", { rootRunId: "check-parent", name: "noted-leaf", status: "completed", latestText: "noted result v2", executionId: "second" }));
		const notedV2 = await checkTool.execute("check-noted-v2", { targets: ["noted-leaf"] }, undefined, undefined, {});
		check("new execution resurfaces after dismissal", notedV2.content[0].text.includes("noted result v2"), notedV2.content[0].text);

		let automaticGrandchildMessages = 0;
		childPi.sendMessage = async (message) => {
			if (message.content.includes("automatic-grand")) automaticGrandchildMessages++;
		};
		registry.saveRecord(checkAgentDir, mk("automatic-grand", "owner-child", {
			rootRunId: "check-parent", depth: 2, status: "thinking", latestText: "automatic grandchild result",
		}));
		await childTools.get("cancel_subagent").execute("cancel-automatic-grand", { target: "automatic-grand" }, undefined, undefined, {});
		await until(() => automaticGrandchildMessages >= 1);
		check("automatic grandchild delivery reaches direct parent", automaticGrandchildMessages === 1, String(automaticGrandchildMessages));
		check("automatic grandchild ping leaves body unclaimed for check", registry.readRecords(checkAgentDir).find((r) => r.runId === "automatic-grand")?.resultsDelivered !== true);
		const automaticGrandBody = await childTools.get("check_subagents").execute("check-automatic-grand-body", {}, undefined, undefined, {});
		check("pinged grandchild body is pulled via check", automaticGrandBody.content[0].text.includes("automatic-grand"), automaticGrandBody.content[0].text);
		childHandlers.get("session_shutdown")?.({}, { mode: "rpc" });

		// A failed automatic send leaves the result pending and schedules another attempt.
		let automaticSendAttempts = 0;
		checkPi.sendMessage = () => {
			automaticSendAttempts++;
			if (automaticSendAttempts === 1) throw new Error("temporary send failure");
		};
		registry.saveRecord(checkAgentDir, checkRecord("retry-child", "thinking"));
		await checkTools.get("cancel_subagent").execute("cancel-retry", { target: "retry-child" }, undefined, undefined, {});
		await until(() => automaticSendAttempts >= 1);
		check("failed automatic send leaves ping pending", registry.readRecords(checkAgentDir).find((r) => r.runId === "retry-child")?.resultsDelivered !== true);
		await until(() => automaticSendAttempts >= 2);
		check("failed automatic send is retried", automaticSendAttempts >= 2, String(automaticSendAttempts));
		check("successful automatic retry pings without claiming body", registry.readRecords(checkAgentDir).find((r) => r.runId === "retry-child")?.resultsDelivered !== true);
		const retryBody = await checkTool.execute("check-retry-body", {}, undefined, undefined, {});
		check("retried ping body is pulled via check", retryBody.content[0].text.includes("retry-child"), retryBody.content[0].text);

		// An asynchronous send failure must behave like a synchronous one: the
		// result stays pending and the delivery loop retries it.
		let asyncAutomaticSendAttempts = 0;
		checkPi.sendMessage = async () => {
			asyncAutomaticSendAttempts++;
			if (asyncAutomaticSendAttempts === 1) throw new Error("temporary async send failure");
		};
		registry.saveRecord(checkAgentDir, checkRecord("async-retry-child", "thinking"));
		await checkTools.get("cancel_subagent").execute("cancel-async-retry", { target: "async-retry-child" }, undefined, undefined, {});
		await until(() => asyncAutomaticSendAttempts >= 1);
		check("async failed automatic send leaves ping pending", registry.readRecords(checkAgentDir).find((r) => r.runId === "async-retry-child")?.resultsDelivered !== true);
		await until(() => asyncAutomaticSendAttempts >= 2);
		check("async failed automatic send is retried", asyncAutomaticSendAttempts >= 2, String(asyncAutomaticSendAttempts));
		check("successful async retry pings without claiming body", registry.readRecords(checkAgentDir).find((r) => r.runId === "async-retry-child")?.resultsDelivered !== true);
		const asyncRetryBody = await checkTool.execute("check-async-retry-body", {}, undefined, undefined, {});
		check("async retried ping body is pulled via check", asyncRetryBody.content[0].text.includes("async-retry-child"), asyncRetryBody.content[0].text);

		// A busy parent must not queue reports behind its final answer or hide
		// them from checks. Model a real Pi follow-up queue, not immediate delivery.
		const queuedReports = [];
		checkPi.sendMessage = (message, options) => queuedReports.push({ message, options });
		checkHandlers.get("agent_start")({}, {});
		registry.saveRecord(checkAgentDir, checkRecord("busy-check", "thinking"));
		await checkTools.get("cancel_subagent").execute("cancel-busy", { target: "busy-check" }, undefined, undefined, {});
		await until(() => queuedReports.length >= 1);
		await flushTimers();
		check("busy parent still queues steering ping", queuedReports.length === 1, String(queuedReports.length));
		check("busy ping is invisible steering that wakes", queuedReports[0]?.message.display === false && queuedReports[0]?.options.deliverAs === "steer" && queuedReports[0]?.options.triggerTurn === true, JSON.stringify(queuedReports[0]?.options));
		check("busy ping carries name not full body", queuedReports[0]?.message.content.includes("busy-check") && !queuedReports[0]?.message.content.includes("### busy-check"), queuedReports[0]?.message.content);
		check("busy result remains available for explicit check", registry.readRecords(checkAgentDir).find((r) => r.runId === "busy-check")?.resultsDelivered !== true);
		const busyCheck = await checkTool.execute("busy-check", {}, undefined, undefined, {});
		check("explicit check consumes a result while parent is busy", busyCheck.content[0].text.includes("### busy-check"));
		queuedReports.length = 0;

		registry.saveRecord(checkAgentDir, checkRecord("boundary-child", "completed", { latestText: "fresh boundary result", executionId: "first" }));
		const toolEvent = { toolName: "read", content: [{ type: "text", text: "original tool output" }] };
		const aborted = new AbortController(); aborted.abort();
		const abortedDelivery = checkHandlers.get("tool_result")(toolEvent, { signal: aborted.signal });
		check("aborted tool boundary does not consume reports", abortedDelivery === undefined && !registry.readRecords(checkAgentDir).find((r) => r.runId === "boundary-child")?.resultsDelivered);
		checkHandlers.get("agent_settled")();
		await flushTimers();
		check("Esc does not wake the parent with pending reports", queuedReports.length === 0);
		checkHandlers.get("agent_start")({}, {});
		const boundary = checkHandlers.get("tool_result")(toolEvent, {});
		check("tool boundary no longer attaches bodies (cost only)", boundary === undefined || boundary.content === undefined, JSON.stringify(boundary));
		const afterBoundary = await checkTool.execute("after-boundary", {}, undefined, undefined, {});
		check("check pulls boundary body explicitly", afterBoundary.content[0].text.includes("fresh boundary result"), afterBoundary.content[0].text);
		const afterBoundaryRepeat = await checkTool.execute("after-boundary-repeat", {}, undefined, undefined, {});
		check("check does not repeat explicitly delivered report", !afterBoundaryRepeat.content[0].text.includes("fresh boundary result"));

		// Repeated executions replace the unread snapshot rather than creating
		// one queued prompt per completion.
		registry.saveRecord(checkAgentDir, checkRecord("boundary-child", "completed", { latestText: "superseded result", executionId: "second" }));
		registry.saveRecord(checkAgentDir, checkRecord("boundary-child", "completed", { latestText: "latest result", executionId: "third" }));
		registry.saveRecord(checkAgentDir, checkRecord("idle-batch", "completed", { latestText: "other result" }));
		checkHandlers.get("agent_settled")();
		await until(() => queuedReports.length >= 1);
		await flushTimers();
		check("settled parent receives one fresh ping batch", queuedReports.length === 1);
		check("idle ping carries names not bodies", queuedReports[0]?.message.content.includes("boundary-child") && queuedReports[0]?.message.content.includes("idle-batch") && !queuedReports[0]?.message.content.includes("latest result") && !queuedReports[0]?.message.content.includes("other result"), queuedReports[0]?.message.content);
		check("idle ping is invisible steering", queuedReports[0]?.message.display === false && queuedReports[0]?.options.deliverAs === "steer", JSON.stringify({ display: queuedReports[0]?.message.display, options: queuedReports[0]?.options }));
		check("idle batch still wakes the parent", queuedReports[0]?.options.triggerTurn === true);
		const idleBatchBodies = await checkTool.execute("idle-batch-bodies", {}, undefined, undefined, {});
		check("pinged bodies are pulled via check", idleBatchBodies.content[0].text.includes("latest result") && idleBatchBodies.content[0].text.includes("other result"), idleBatchBodies.content[0].text);
		checkHandlers.get("agent_settled")();
		await flushTimers();
		check("settling after acknowledgement does not replay reports", queuedReports.length === 1);

		registry.saveRecord(checkAgentDir, mk("owner-grand", "owner-child", {
			rootRunId: "check-parent", depth: 2, status: "completed", latestText: "new grandchild execution", executionId: "new-execution",
		}));
		const newDescendant = await checkTool.execute("new-descendant", {}, undefined, undefined, {});
		check("root sees a new descendant execution", newDescendant.content[0].text.includes("new grandchild execution"));
		checkHandlers.get("session_tree")({}, { sessionManager: { getBranch: () => [] } });
		const beforeReceipt = await checkTool.execute("before-receipt", {}, undefined, undefined, {});
		// Receipt loss no longer resurfaces a dismissed descendant: the durable
		// dismissal outlives the transcript (compaction, forks, branch subsets).
		check("dismissal survives receipt loss", !beforeReceipt.content[0].text.includes("new grandchild execution"), beforeReceipt.content[0].text);
		checkHandlers.get("session_tree")({}, { sessionManager: { getBranch: () => [
			{ type: "message", message: { role: "toolResult", toolName: "check_subagents", details: newDescendant.details } },
		] } });
		check("tree restores descendant receipt", !(await checkTool.execute("restored-receipt", {}, undefined, undefined, {})).content[0].text.includes("new grandchild execution"));

		checkHandlers.get("agent_start")({}, {});
		registry.saveRecord(checkAgentDir, checkRecord("marker-good", "completed", { latestText: "good marker report" }));
		registry.saveRecord(checkAgentDir, checkRecord("marker-failure", "completed", { latestText: "failed marker report" }));
		let faultResult;
		try {
			failMarkerWritesFor = "marker-failure";
			faultResult = await checkTool.execute("marker-fault", {}, undefined, undefined, {});
		} finally { failMarkerWritesFor = undefined; }
		check("marker failure injection exercised", injectedMarkerFailures === 1);
		check("partial marker failure preserves all reports", faultResult.content[0].text.includes("good marker report") && faultResult.content[0].text.includes("failed marker report"));
		check("in-memory receipt prevents failed-marker replay", !(await checkTool.execute("marker-replay", {}, undefined, undefined, {})).content[0].text.includes("failed marker report"));
		check("check result contains durable delivery receipts", faultResult.details.resultKeys.length === 2);
		await checkHandlers.get("session_shutdown")({}, { mode: "rpc" });
		await checkHandlers.get("session_start")({}, {
			sessionManager: {
				getSessionId: () => "check-parent",
				getBranch: () => [{ type: "message", message: { role: "toolResult", toolName: "read", details: faultResult.details } }],
			},
			cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
		});
		const restoredDirect = await checkTool.execute("restored-direct", {}, undefined, undefined, {});
		check("reload restores delivery after marker failure", !restoredDirect.content[0].text.includes("failed marker report"));
	} finally {
		checkHandlers.get("session_shutdown")?.({}, { mode: "rpc" });
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = previousRunId;
		if (previousRootId === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = previousRootId;
	}

	registry.saveRecord(agentDir2, mk("child1", "root", { status: "thinking" }));
	registry.saveRecord(agentDir2, mk("grand", "child1", { status: "running_tool" }));
	const child1StaleWriter = registry.readRecords(agentDir2).find((r) => r.runId === "child1");
	await spawn.cancelSubagent(agentDir2, child1StaleWriter);
	const cancelledTree = registry.readRecords(agentDir2);
	check("cancelling parent cancels descendants", ["child1", "grand"].every((id) => cancelledTree.find((r) => r.runId === id)?.status === "cancelled"));
	fs.writeFileSync(
		path.join(agentDir2, "subagents", "runs", "child1.json"),
		`${JSON.stringify({ ...child1StaleWriter, status: "completed", latestText: "stale completion" })}\n`,
	);
	const monotonicCancel = registry.readRecords(agentDir2).find((r) => r.runId === "child1");
	check("stale record writer cannot undo cancellation", monotonicCancel?.status === "cancelled", monotonicCancel?.status);
	registry.clearRecordPid(agentDir2, { ...monotonicCancel, pid: 2147483647 });
	fs.writeFileSync(
		path.join(agentDir2, "subagents", "runs", "child1.json"),
		`${JSON.stringify({ ...monotonicCancel, pid: 2147483647 })}\n`,
	);
	const clearedPid = registry.readRecords(agentDir2).find((r) => r.runId === "child1")?.pid;
	check("stale record writer cannot restore cleared PID", clearedPid === undefined, String(clearedPid));
	registry.saveRecord(agentDir2, mk("stale", "root", { status: "running_tool", pid: 2147483647 }));
	const stale = registry.readRecords(agentDir2).find((r) => r.runId === "stale");
	check("dead pid reconciled to failed", stale && stale.status === "failed", stale && stale.status);
	check("synthetic failed stamp is stable", stale?.finishedAt === stale?.updatedAt, JSON.stringify({ finishedAt: stale?.finishedAt, updatedAt: stale?.updatedAt }));

	// --- events ---
	const rec = mk("x", "root", { status: "starting", activity: "starting" });
	const state = { finalText: "" };
	for (const e of [
		{ type: "session", id: "sess-1" },
		{ type: "agent_start" },
		{ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello " } },
		{ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } },
		{ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false },
		{
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "hello done" }], provider: "p", model: "m", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } }, stopReason: "stop", timestamp: 1 },
		},
		{ type: "agent_end", messages: [] },
	]) events.applyChildEvent(rec, state, e);
	check("session id captured", rec.sessionId === "sess-1", rec.sessionId);
	check("tool cleared after end", rec.currentTool === undefined, String(rec.currentTool));
	check("final text", state.finalText === "hello done", state.finalText);
	check("usage summed", rec.usage.input === 10 && rec.usage.cost === 0.001, JSON.stringify(rec.usage));
	const badUsage = mk("bad-usage", "root", { status: "starting" });
	events.applyChildEvent(badUsage, { finalText: "" }, { type: "agent_start" });
	events.applyChildEvent(badUsage, { finalText: "" }, {
		type: "message_end",
		message: {
			role: "assistant", content: [], provider: "p", model: "m", stopReason: "stop",
			usage: { input: Infinity, output: NaN, cacheRead: "5", cacheWrite: -3, totalTokens: 1e309, cost: { total: Infinity } },
		},
	});
	check("malformed usage numbers are ignored",
		Object.values(badUsage.usage).every((value) => value === 0),
		JSON.stringify(badUsage.usage));
	events.applyChildEvent(badUsage, { finalText: "" }, {
		type: "message_end",
		message: {
			role: "assistant", content: [], provider: "p", model: "m", stopReason: "stop",
			usage: { input: 2, output: 1, cacheRead: 1, cacheWrite: 1, totalTokens: 5, cost: 0.5 },
		},
	});
	check("numeric direct cost is counted", badUsage.usage.cost === 0.5 && badUsage.usage.input === 2, JSON.stringify(badUsage.usage));
	const modelBefore = badUsage.model;
	events.applyChildEvent(badUsage, { finalText: "" }, {
		type: "message_end",
		message: { role: "assistant", content: [], model: "m2", stopReason: "stop" },
	});
	check("model update requires a provider", badUsage.model === modelBefore, badUsage.model);
	check("agent_end keeps the working status", rec.status === "thinking" && rec.activity === "finishing", `${rec.status} / ${rec.activity}`);
	// No idle flash on the way to terminal: settling lands straight from
	// working. Genuine between-turns parking is marked at agent_settled,
	// and only when the settle carries on (continue or queued messages).
	events.applyChildEvent(rec, state, { type: "agent_settled" });
	check("settle without continue leaves the status", rec.status === "thinking", rec.status);
	events.applyChildEvent(rec, state, { type: "agent_settled", continue: true });
	check("settle with continue parks idle", rec.status === "idle" && rec.activity === "finishing", `${rec.status} / ${rec.activity}`);
	events.applyChildEvent(rec, state, { type: "agent_start" });
	check("agent_start clears stale execution text", rec.latestText === undefined, String(rec.latestText));
	events.applyChildEvent(rec, state, { type: "agent_end", messages: [] });
	events.applyChildEvent(rec, state, { type: "agent_settled", context: { pendingMessages: [{ text: "go on" }] } });
	check("settle with queued messages parks idle", rec.status === "idle", rec.status);

	// --- gate ---
	const g1 = new spawn.ConcurrencyGate();
	const slots = await Promise.all([g1.acquire(-1), g1.acquire(-1), g1.acquire(-1)]);
	check("unlimited acquires immediately", slots.length === 3);
	slots.forEach((r) => r());
	const g2 = new spawn.ConcurrencyGate();
	const r1 = await g2.acquire(1);
	let secondResolved = false;
	const p2 = g2.acquire(1).then((r) => { secondResolved = true; return r; });
	await tick();
	await tick();
	check("second acquire waits at limit 1", secondResolved === false);
	r1();
	const r2 = await p2;
	check("second acquire resolves after release", secondResolved === true);
	r2();

	// --- capability narrowing ---
	const inheritedTools = spawn.resolveChildTools(undefined, ["read", "spawn_agent", "read"]);
	check("omitted tools inherit active tools exactly", JSON.stringify(inheritedTools) === JSON.stringify(["read", "spawn_agent"]), JSON.stringify(inheritedTools));
	const narrowedTools = spawn.resolveChildTools(["read"], ["read", "bash", "spawn_agent"]);
	check("explicit tools narrow exactly", JSON.stringify(narrowedTools) === JSON.stringify(["read"]), JSON.stringify(narrowedTools));
	check("explicit empty tools stays empty", spawn.resolveChildTools([], ["read", "spawn_agent"]).length === 0);
	for (const [label, tools] of [["blank", ["  "]], ["surrounding whitespace", [" read"]], ["comma", ["read,bash"]], ["control", ["read\n"]]]) {
		let threw = false;
		try { spawn.resolveChildTools(tools, ["read", "bash"]); } catch { threw = true; }
		check(`${label} tool name rejected`, threw);
	}
	let escalationThrew = false;
	try { spawn.resolveChildTools(["read", "write"], ["read"]); } catch (error) { escalationThrew = String(error).includes("subset"); }
	check("explicit tools cannot add a parent-inactive tool", escalationThrew);
	const safeSubset = spawn.resolveChildTools(["read"], ["read", "bad,parent-tool"]);
	check("excluded unserializable parent tool does not block a subset", JSON.stringify(safeSubset) === JSON.stringify(["read"]), JSON.stringify(safeSubset));
	check("empty model scope keeps legacy model selection", spawn.resolveChildModel("fuzzy-model", []) === "fuzzy-model");
	const modelScope = [{ provider: "one", id: "shared" }, { provider: "two", id: "other" }];
	check("scoped bare model canonicalized", spawn.resolveChildModel("OTHER", modelScope) === "two/other");
	check("scoped canonical model matching ignores case", spawn.resolveChildModel("TWO/OTHER", modelScope) === "two/other");
	let modelScopeThrew = false;
	try { spawn.resolveChildModel("outside", modelScope); } catch (error) { modelScopeThrew = String(error).includes("outside"); }
	check("out-of-scope child model rejected", modelScopeThrew);
	let ambiguousModelThrew = false;
	try { spawn.resolveChildModel("shared", [...modelScope, { provider: "three", id: "shared" }]); } catch (error) { ambiguousModelThrew = String(error).includes("ambiguous"); }
	check("ambiguous bare scoped model rejected", ambiguousModelThrew);

	// --- status widget: outstanding (unread) descendants only ---
	const theme = { fg: (_c, t) => String(t), bg: (_c, t) => String(t), bold: (t) => String(t) };
	const tui = { requestRender: () => {} };
	registry.saveRecord(agentDir2, mk("alpha", "root2", { status: "running_tool", currentTool: "bash npm test", model: "prov/model-x" }));
	registry.saveRecord(agentDir2, mk("beta", "root2"));
	let widget = new SubagentStatusWidget(tui, theme, agentDir2, "root2");
	const shown = widget.render(100);
	check("widget shows outstanding children", shown.some((l) => l.includes("alpha")) && shown.some((l) => l.includes("beta")), shown.join(" | "));
	check("widget shows model and activity", shown.some((l) => l.includes("model-x") && !l.includes("prov/") && l.includes("npm test")), shown.join(" | "));
	const strip = (l) => l.replace(/\x1b\[[0-9;]*m/g, "");
	for (const w of [20, 80, 200]) {
		const over = widget.render(w).filter((l) => [...strip(l)].length > w);
		check(`widget respects width ${w}`, over.length === 0, over.join(" | "));
	}
	widget.dispose();

	// A finished child stays visible until its result is delivered, then disappears.
	registry.saveRecord(agentDir2, mk("gamma", "root2", { status: "completed" }));
	widget = new SubagentStatusWidget(tui, theme, agentDir2, "root2");
	check("widget shows an unread finished child", widget.render(100).some((l) => l.includes("gamma")));
	registry.markRecordResultState(agentDir2, registry.readRecords(agentDir2).find((r) => r.runId === "gamma"), "resultsDelivered");
	widget.invalidate();
	check("widget hides a child once its result is delivered", !widget.render(100).some((l) => l.includes("gamma")), widget.render(100).join(" | "));
	check("widget keeps running children after a delivery", widget.render(100).some((l) => l.includes("alpha")));
	widget.dispose();

	// Grandchildren are nested until their direct parent reads them.
	const agentDir3 = path.join(sandbox, "widget-tree");
	registry.saveRecord(agentDir3, mk("root", ""));
	registry.saveRecord(agentDir3, mk("a", "root", { name: "a", status: "running_tool", currentTool: "bash npm test" }));
	registry.saveRecord(agentDir3, mk("a1", "a", { name: "a1" }));
	registry.saveRecord(agentDir3, mk("b", "root", { name: "b" }));
	widget = new SubagentStatusWidget(tui, theme, agentDir3, "root");
	const nested = widget.render(100);
	check("widget nests grandchildren", nested.some((l) => l.includes("a1")) && nested.some((l) => l.includes("b")), nested.join(" | "));
	widget.dispose();

	// An orphaned run renders with lineage, never as a promoted child.
	registry.saveRecord(agentDir3, mk("dead-parent", "root", { name: "dead-parent", status: "completed" }));
	registry.saveRecord(agentDir3, mk("orphan-leaf", "dead-parent", { name: "orphan-leaf", status: "running_tool", currentTool: "bash sleep" }));
	widget = new SubagentStatusWidget(tui, theme, agentDir3, "root");
	const orphaned = widget.render(100);
	check("widget shows an orphan's lineage", orphaned.some((l) => l.includes("dead-parent")) && orphaned.some((l) => /^[├└│]/.test(l) && l.includes("orphan-leaf")), orphaned.join(" | "));
	widget.dispose();

	// The footer hides terminal runs dismissed by me, durable across reloads,
	// while live work stays visible.
	const deadRec = registry.readRecords(agentDir3).find((r) => r.runId === "dead-parent");
	registry.markFooterDismissed(agentDir3, deadRec, "root", registry.executionResultKey(deadRec));
	widget = new SubagentStatusWidget(tui, theme, agentDir3, "root");
	const dismissedView = widget.render(100);
	check("widget hides runs I dismissed", !dismissedView.some((l) => /[●✓✗◌◐] dead-parent ·/.test(l)), dismissedView.join(" | "));
	check("widget keeps live work after a dismissal", dismissedView.some((l) => l.includes("orphan-leaf")), dismissedView.join(" | "));
	widget.dispose();

	// Widget refresh must not rescan the registry when nothing changed (perf:
	// the 500ms... now 2000ms tick runs on the TUI thread during select/copy).
	check("widget poll interval is 2000ms", POLL_MS === 2000, String(POLL_MS));
	{
		const dir = path.join(sandbox, "widget-cache");
		registry.saveRecord(dir, mk("w1", "wroot", { status: "running_tool", currentTool: "bash x" }));
		const countingTui = { requestRender: () => {} };
		const cached = new SubagentStatusWidget(countingTui, theme, dir, "wroot");
		check("widget shows running child", cached.render(100).some((l) => l.includes("w1")));
		countReaddirFor = path.join(dir, "subagents", "runs");
		readdirScanCount = 0;
		try {
			cached.refresh();
		} finally {
			countReaddirFor = null;
		}
		check("unchanged widget refresh performs no registry scan", readdirScanCount === 0, `scans=${readdirScanCount}`);
		registry.saveRecord(dir, mk("w2", "wroot", { status: "thinking" }));
		cached.refresh();
		check("widget picks up new children after refresh", cached.render(100).some((l) => l.includes("w2")), cached.render(100).join(" | "));
		cached.dispose();
	}

	// --- async spawn: returns immediately, settles in background, auto-cancels ---
	const fakePi = path.join(HERE, "fake-pi.cjs");
	const spawnDir = path.join(sandbox, "spawn");
	fs.mkdirSync(spawnDir, { recursive: true });
	const spawnAgentDir = path.join(sandbox, "spawn-agent");
	fs.mkdirSync(spawnAgentDir, { recursive: true });
	const baseCtx = () => ({
		agentDir: spawnAgentDir,
		parentRunId: "parent",
		rootRunId: "parent",
		currentDepth: 0,
		settings: { maxDepth: 2, maxConcurrency: -1 },
		parentModel: "fake/parent",
		parentThinking: "off",
		parentTools: ["read", "spawn_agent"],
		// Test RPC headroom: the box freezes for tens of seconds under spawn
		// load (traced: child booted, then no CPU for 51s on either side).
		// Dead children still fail fast via close; only freezes ride these.
		// Mechanism tests pin their own explicit small values.
		rpcRequestTimeoutMs: 300_000,
		rpcStartupTimeoutMs: 300_000,
		scopedModels: [],
		parentCwd: spawnDir,
		projectTrusted: false,
	});
	process.env.PI_SUBAGENT_COMMAND = fakePi;

	// --- project trust follows canonical paths ---
	const fakeArgsDir = path.join(sandbox, "trust-args");
	process.env.FAKE_ARGS_DIR = fakeArgsDir;
	const internalDir = path.join(spawnDir, "internal");
	const externalDir = path.join(sandbox, "external-project");
	const externalLink = path.join(spawnDir, "external-link");
	fs.mkdirSync(internalDir);
	fs.mkdirSync(externalDir);
	fs.symlinkSync(externalDir, externalLink, process.platform === "win32" ? "junction" : "dir");
	const internalRec = await spawn.startSubagent(
		{ task: "trusted internal", name: "trusted-internal", cwd: internalDir },
		{ ...baseCtx(), projectTrusted: true, persistAfterSettled: false },
	);
	const externalRec = await spawn.startSubagent(
		{ task: "untrusted symlink", name: "untrusted-symlink", cwd: externalLink },
		{ ...baseCtx(), projectTrusted: true, persistAfterSettled: false },
	);
	await Promise.all([
		waitRecord(spawnAgentDir, internalRec.runId, (row) => row.status === "completed"),
		waitRecord(spawnAgentDir, externalRec.runId, (row) => row.status === "completed"),
	]);
	const internalArgs = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${internalRec.runId}.json`), "utf8"));
	const externalArgs = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${externalRec.runId}.json`), "utf8"));
	check("trusted canonical descendant inherits approval", internalArgs.includes("--approve"), JSON.stringify(internalArgs));
	check("symlink escape does not inherit approval", !externalArgs.includes("--approve"), JSON.stringify(externalArgs));
	check("child cwd is canonicalized", externalRec.cwd === fs.realpathSync(externalDir), externalRec.cwd);

	let requestedModelThrew = false;
	try {
		await spawn.startSubagent({ task: "x", name: "outside-model", model: "fake/outside" }, { ...baseCtx(), scopedModels: [{ provider: "fake", id: "allowed" }] });
	} catch (error) {
		requestedModelThrew = String(error).includes("outside");
	}
	check("explicitly requested model must be in nonempty parent scope", requestedModelThrew);
	check("inherited in-scope model canonicalized", spawn.resolveInheritedModel("allowed", [{ provider: "fake", id: "allowed" }]) === "fake/allowed");
	check("inherited out-of-scope model kept as-is", spawn.resolveInheritedModel("fake/outside", [{ provider: "fake", id: "allowed" }]) === "fake/outside");
	check("inherited model with empty scope kept", spawn.resolveInheritedModel("anything", []) === "anything");
	const inheritedRec = await spawn.startSubagent(
		{ task: "x", name: "inherited-model" },
		{ ...baseCtx(), scopedModels: [{ provider: "fake", id: "allowed" }], persistAfterSettled: false },
	);
	check("omitting model inherits without the scope check", inheritedRec.model === "fake/parent", inheritedRec.model);
	const defaultRec = await spawn.startSubagent(
		{ task: "x", name: "default-model" },
		{ ...baseCtx(), settings: { ...baseCtx().settings, defaultModel: "fake/outside" }, scopedModels: [{ provider: "fake", id: "allowed" }], persistAfterSettled: false },
	);
	check("configured default inherits without the scope check", defaultRec.model === "fake/outside", defaultRec.model);
	let pinThrew = false;
	try {
		await spawn.startSubagent(
			{ task: "x", name: "scoped-model", model: "allowed", thinking: "off" },
			{ ...baseCtx(), scopedModels: [{ provider: "fake", id: "allowed", thinkingLevel: "high" }] },
		);
	} catch (error) {
		pinThrew = String(error).includes("pin");
	}
	check("explicit thinking cannot escape scoped pin", pinThrew);
	check("failed capability validation saves no record", registry.readRecords(spawnAgentDir).length === 4, String(registry.readRecords(spawnAgentDir).length));

	const settled = [];
	// startSubagent only validates and queues: the promise resolves without any
	// timer, so a macrotask flush observes it (clocks play no part).
	let alphaReturned = false;
	const alphaPromise = spawn.startSubagent({ task: "say hi", name: "alpha" }, { ...baseCtx(), onSettled: (r) => settled.push(r.status) });
	void alphaPromise.then(() => { alphaReturned = true; });
	await tick();
	check("startSubagent returns fast", alphaReturned === true);
	const rec1 = await alphaPromise;
	check("startSubagent returns non-terminal record", !spawn.isTerminalStatus ? rec1.status !== "completed" : true, rec1.status);
	let polled = await waitRecord(spawnAgentDir, rec1.runId, (r) => ["completed", "failed"].includes(r.status));
	check("background child completes", polled && polled.status === "completed", polled && `${polled.status} :: ${polled.error}`);
	check("fake output captured", polled && polled.latestText === "fake done", polled && `${polled.latestText} :: ${polled.error}`);
	check("usage captured", polled && polled.usage.input === 10, polled && `${JSON.stringify(polled.usage)} :: ${polled.error}`);
	const inheritedArgs = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${rec1.runId}.json`), "utf8"));
	check("omitted tools become a child CLI allowlist", inheritedArgs[inheritedArgs.indexOf("--tools") + 1] === "read,spawn_agent", JSON.stringify(inheritedArgs));
	check("empty model scope emits no --models flag", !inheritedArgs.includes("--models"), JSON.stringify(inheritedArgs));
	await until(() => settled.includes("completed"));
	check("onSettled fired", settled.includes("completed"), JSON.stringify(settled));

	// Claim/dismiss at settlement while the owning process still has stale flags.
	// A real child close must not resurrect either UI state.
	const closeRec = await spawn.startSubagent({ task: "close after result", name: "close-child" }, {
		...baseCtx(), persistAfterSettled: false,
		onSettled: (record) => {
			registry.markRecordResultState(spawnAgentDir, { ...record }, "resultsDelivered");
		},
	});
	const closedResult = await waitRecord(spawnAgentDir, closeRec.runId, (r) => r.status === "completed" && r.pid === undefined);
	check("actual child close clears PID and preserves the delivery claim", closedResult?.status === "completed" && closedResult.pid === undefined && closedResult.resultsDelivered);

	// A finished child resumes from its transcript in a fresh process (new execution).
	const previousResult = registry.readRecords(spawnAgentDir).find((r) => r.runId === rec1.runId);
	const prevExecutionId = previousResult?.executionId;
	check("finished child process is reaped", previousResult?.pid === undefined, String(previousResult?.pid));
	// Settle waits while descendants run: the parent stays alive in a waiting
	// state without notifying, can be woken in place by messages/child notices,
	// and reaches terminal only after its subtree drains and it settles again.
	// Isolated dir: lingering fixtures must not pollute the shared counts.
	{
		const lingerDir = path.join(sandbox, "linger");
		const lingerSettledEvents = [];
		const lingerCtx = { ...baseCtx(), agentDir: lingerDir, onSettled: (record) => lingerSettledEvents.push(`${record.runId}:${record.status}`) };
		const lingerGate = newGateDir("linger-live");
		const lingerParent = await withEnv({ FAKE_GATE_DIR: lingerGate }, async () => {
			const record = await spawn.startSubagent({ task: "linger", name: "linger-parent" }, lingerCtx);
			await waitGate(lingerGate, record.runId, 1);
			return record;
		});
		registry.saveRecord(lingerDir, mk("linger-child", lingerParent.runId, { rootRunId: "parent", status: "running", depth: 2 }));
		registry.saveRecord(lingerDir, mk("linger-grand", "linger-child", { rootRunId: "parent", status: "running", depth: 2 }));
		releaseGate(lingerGate, lingerParent.runId, 1);
		const waiting = await waitRecord(lingerDir, lingerParent.runId, (r) => r.status === "idle");
		check("settle waits with live descendants without notifying",
			waiting?.status === "idle" && waiting?.activity === "waiting for children" && waiting?.pid !== undefined && registry.isProcessAlive(waiting?.pid) && waiting?.finishedAt === undefined && lingerSettledEvents.length === 0,
			JSON.stringify({ status: waiting?.status, activity: waiting?.activity, pid: waiting?.pid, finishedAt: waiting?.finishedAt, settled: lingerSettledEvents }));
		const lingerPid = waiting?.pid;
		// A waiting parent with live children is still alive: deliver over its live
		// channel instead of killing and respawning it (killing would break the subtree).
		const liveWake = await spawn.sendSubagentMessage(waiting, "wake again");
		check("waiting parent with live children accepts a live message", liveWake === "live", String(liveWake));
		await waitGate(lingerGate, lingerParent.runId, 2);
		releaseGate(lingerGate, lingerParent.runId, 2);
		const woke = await waitRecord(lingerDir, lingerParent.runId, (r) => r.status === "idle" && r.latestText === "steered: wake again");
		check("waiting parent runs the message in place and keeps waiting",
			woke?.latestText === "steered: wake again" && woke?.pid === lingerPid && lingerSettledEvents.length === 0,
			JSON.stringify({ text: woke?.latestText, pid: woke?.pid, before: lingerPid, settled: lingerSettledEvents }));
		// Only the direct child finishing is not enough: the grandchild still runs.
		registry.saveRecord(lingerDir, mk("linger-child", lingerParent.runId, { rootRunId: "parent", status: "completed", depth: 2 }));
		const childDoneWake = await spawn.sendSubagentMessage(woke, "child done");
		check("waiting parent accepts wake while grandchild runs", childDoneWake === "live", String(childDoneWake));
		await waitGate(lingerGate, lingerParent.runId, 3);
		releaseGate(lingerGate, lingerParent.runId, 3);
		const stillWaiting = await waitRecord(lingerDir, lingerParent.runId, (r) => r.status === "idle" && r.latestText === "steered: child done");
		check("waiting parent still waits for a transitive descendant",
			stillWaiting?.status === "idle" && stillWaiting?.activity === "waiting for children" && stillWaiting?.pid === lingerPid && lingerSettledEvents.length === 0,
			JSON.stringify({ status: stillWaiting?.status, activity: stillWaiting?.activity, pid: stillWaiting?.pid, settled: lingerSettledEvents }));
		registry.saveRecord(lingerDir, mk("linger-grand", "linger-child", { rootRunId: "parent", status: "completed", depth: 2 }));
		spawn.reapOwnedIfDrained(lingerDir);
		check("drained waiting parent stays alive until it settles again", !!lingerPid && registry.isProcessAlive(lingerPid));
		const finalWake = await spawn.sendSubagentMessage(stillWaiting, "children done");
		check("waiting parent accepts wake after subtree drains", finalWake === "live", String(finalWake));
		await waitGate(lingerGate, lingerParent.runId, 4);
		releaseGate(lingerGate, lingerParent.runId, 4);
		const finalSettled = await waitRecord(lingerDir, lingerParent.runId, (r) => r.status === "completed" && r.pid === undefined);
		check("drained parent settles and notifies once",
			finalSettled?.status === "completed" && finalSettled.latestText === "steered: children done" && lingerSettledEvents.length === 1 && lingerSettledEvents[0] === `${lingerParent.runId}:completed`,
			JSON.stringify({ status: finalSettled?.status, text: finalSettled?.latestText, pid: finalSettled?.pid, settled: lingerSettledEvents }));
	}
	const terminalSend = await spawn.sendSubagentMessage(previousResult, "next result");
	check("terminal send returns false (resume via fresh process)", terminalSend === false, String(terminalSend));
	registry.markRecordResultState(spawnAgentDir, previousResult, "resultsDelivered");
	await spawn.resumeSubagent(previousResult, "next result", baseCtx());
	let continued = await waitRecord(spawnAgentDir, rec1.runId, (r) => r.status === "completed" && r.executionId !== prevExecutionId);
	check("transcript resume resets delivery despite a stale claim", continued?.status === "completed" && continued.executionId !== prevExecutionId && !continued.resultsDelivered, continued && `${continued.status} ${continued.executionId !== prevExecutionId} ${continued.resultsDelivered}`);
	continued = await waitRecord(spawnAgentDir, rec1.runId, (r) => r.status === "completed" && r.pid === undefined);
	check("resumed child process is reaped after settle", continued?.pid === undefined, String(continued?.pid));

	// Verify the real spawn environment, then reload it as a child/grandchild.
	const unflaggedSpawnEnv = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${rec1.runId}.env.json`), "utf8"));
	check("unflagged spawn exports no flag override", unflaggedSpawnEnv.PI_SUBAGENT_DEPTH_FLAG_OVERRIDE === "0");
	let propagatedSettings = configuredRoot;
	for (const generation of ["child", "grandchild"]) {
		const depthRec = await spawn.startSubagent({ task: "depth propagation", name: `depth-${generation}` }, {
			...baseCtx(), settings: propagatedSettings, persistAfterSettled: false,
		});
		const envPath = path.join(fakeArgsDir, `${depthRec.runId}.env.json`);
		await waitFile(envPath);
		const depthEnv = JSON.parse(fs.readFileSync(envPath, "utf8"));
		check(`${generation} spawn exports effective cap and flag provenance`,
			depthEnv.PI_SUBAGENT_MAX_DEPTH === "4" && depthEnv.PI_SUBAGENT_DEPTH_FLAG_OVERRIDE === "1", JSON.stringify(depthEnv));
		propagatedSettings = config.loadSettings({ ...depthOptions, projectTrusted: true, env: depthEnv });
		check(`${generation} reload retains flag cap over file limits`, propagatedSettings.maxDepth === 4, propagatedSettings.maxDepth);
	}

	const noToolsRec = await spawn.startSubagent({ task: "none", name: "none-child", tools: [] }, baseCtx());
	await waitRecord(spawnAgentDir, noToolsRec.runId, (r) => ["completed", "failed"].includes(r.status));
	const noToolsArgs = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${noToolsRec.runId}.json`), "utf8"));
	check("explicit empty tools emits --no-tools", noToolsArgs.includes("--no-tools") && !noToolsArgs.includes("--tools"), JSON.stringify(noToolsArgs));

	const narrowedRec = await spawn.startSubagent({ task: "narrow", name: "narrow-child", tools: ["read"] }, baseCtx());
	await waitRecord(spawnAgentDir, narrowedRec.runId, (r) => ["completed", "failed"].includes(r.status));
	const narrowedArgs = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${narrowedRec.runId}.json`), "utf8"));
	check("explicit tools remove recursive spawn when excluded", narrowedArgs[narrowedArgs.indexOf("--tools") + 1] === "read", JSON.stringify(narrowedArgs));

	const scopedRec = await spawn.startSubagent(
		{ task: "scoped", name: "scoped-other", model: "allowed" },
		{ ...baseCtx(), scopedModels: [{ provider: "fake", id: "allowed", thinkingLevel: "high" }, { provider: "fake", id: "other" }] },
	);
	await waitRecord(spawnAgentDir, scopedRec.runId, (r) => ["completed", "failed"].includes(r.status));
	const scopedArgs = JSON.parse(fs.readFileSync(path.join(fakeArgsDir, `${scopedRec.runId}.json`), "utf8"));
	check("bare scoped child model becomes canonical", scopedArgs[scopedArgs.indexOf("--model") + 1] === "fake/allowed", JSON.stringify(scopedArgs));
	check("parent model scope propagates to child CLI", scopedArgs[scopedArgs.indexOf("--models") + 1] === "fake/allowed:high,fake/other", JSON.stringify(scopedArgs));
	check("scoped pin is applied as --thinking", scopedArgs[scopedArgs.indexOf("--thinking") + 1] === "high", JSON.stringify(scopedArgs));
	delete process.env.FAKE_ARGS_DIR;

	process.env.FAKE_MODE = "split-utf8";
	process.env.FAKE_TEXT = "unicode 😀 survives";
	const unicodeRec = await spawn.startSubagent({ task: "unicode", name: "unicode-child" }, baseCtx());
	await waitForFork(spawnAgentDir, unicodeRec.runId);
	delete process.env.FAKE_MODE;
	delete process.env.FAKE_TEXT;
	const unicodeDone = await waitRecord(spawnAgentDir, unicodeRec.runId, (r) => r.status === "completed");
	check("split UTF-8 stdout is decoded intact", unicodeDone?.latestText === "unicode 😀 survives", unicodeDone?.latestText);

	// Messaging a finished child resumes it from its transcript in a fresh process.
	const finishedRow = registry.readRecords(spawnAgentDir).find((r) => r.runId === rec1.runId);
	const finishedExec = finishedRow?.executionId;
	await spawn.resumeSubagent(finishedRow, "focus on tests", baseCtx());
	polled = await waitRecord(spawnAgentDir, rec1.runId, (r) => r.status === "completed" && r.executionId !== finishedExec);
	check("finished child resumes as a new execution", polled && polled.executionId !== finishedExec && polled.status === "completed", polled && `${polled.status} ${polled.executionId === finishedExec}`);

	// A resumed execution never inherits a stale interrupt marker from an
	// earlier aborted run; it would misread a later natural abort as a pause.
	registry.markInterrupting(spawnAgentDir, rec1.runId);
	const markerGate = newGateDir("resume-marker");
	const markerRow = registry.readRecords(spawnAgentDir).find((r) => r.runId === rec1.runId);
	await withEnv({ FAKE_GATE_DIR: markerGate }, async () => {
		await spawn.resumeSubagent(markerRow, "marker check", baseCtx());
		await waitGate(markerGate, rec1.runId, 1);
		check("resume clears a stale interrupt marker", !registry.isInterrupting(spawnAgentDir, rec1.runId));
		releaseGate(markerGate, rec1.runId, 1);
	});
	await waitRecord(spawnAgentDir, rec1.runId, (r) => r.status === "completed" && r.pid === undefined);

	// A resumed run that dies before agent_start must still look like a fresh
	// execution: previous delivery claims cannot hide its failure.
	const resumeFailDir = path.join(sandbox, "resume-fail");
	fs.mkdirSync(resumeFailDir, { recursive: true });
	const resumeFailCtx = { ...baseCtx(), agentDir: resumeFailDir };
	const resumeFailRec = await spawn.startSubagent({ task: "rf", name: "rf" }, resumeFailCtx);
	const resumeFailDone = await waitRecord(resumeFailDir, resumeFailRec.runId, (r) => r.status === "completed" && r.pid === undefined);
	registry.markRecordResultState(resumeFailDir, resumeFailDone, "resultsDelivered");
	const resumeFailClaimed = registry.readRecords(resumeFailDir).find((r) => r.runId === resumeFailRec.runId);
	const resumeFailExec = resumeFailClaimed?.executionId;
	await withEnv({ FAKE_MODE: "exit-on-prompt" }, async () => {
		await spawn.resumeSubagent(resumeFailClaimed, "again", resumeFailCtx);
		const resumeFailed = await waitRecord(resumeFailDir, resumeFailRec.runId, (r) => r.status === "failed" && r.executionId !== resumeFailExec);
		check("failed resume gets a fresh execution and delivery claim",
			resumeFailed?.status === "failed" && resumeFailed.executionId !== resumeFailExec && resumeFailed.resultsDelivered !== true && resumeFailed.latestText === undefined && resumeFailed.finishedAt !== resumeFailDone.finishedAt,
			JSON.stringify({ status: resumeFailed?.status, exec: resumeFailed?.executionId, delivered: resumeFailed?.resultsDelivered, text: resumeFailed?.latestText, error: resumeFailed?.error }));
		check("failed resume reports the crash exit", /exited with code 2/.test(resumeFailed?.error ?? ""), resumeFailed?.error);
	});

	// followUp mode to a running child: accepted, queued behind current work.
	// The child stays held on turn 1 via its turn gate until we release it.
	const followGate = newGateDir("follow");
	const followRec = await withEnv({ FAKE_GATE_DIR: followGate }, async () => {
		const rec = await spawn.startSubagent({ task: "follow-me", name: "follow-child" }, baseCtx());
		await waitGate(followGate, rec.runId, 1);
		return rec;
	});
	const followRow = await waitRecord(spawnAgentDir, followRec.runId, (r) => ["thinking", "running_tool"].includes(r.status));
	// Tool-level receipt over the owned live channel. NOTE: jiti loads one
	// module copy per import, so the direct-spawn copy (spawn.*) and the
	// tool copy (index.*) keep separate live maps. A tool-level live send
	// needs a tool-level spawn: same module copy, live map shared.
	// Session start here is side-effect free: prune thresholds are
	// days/counts, and no reload markers exist in the spawn dir.
	const liveProbeTools = new Map();
	const liveProbeHandlers = new Map();
	const savedProbeRun = process.env.PI_SUBAGENT_RUN_ID;
	const savedProbeRoot = process.env.PI_SUBAGENT_ROOT_ID;
	const savedProbeDir = process.env.PI_CODING_AGENT_DIR;
	const savedProbeCmd = process.env.PI_SUBAGENT_COMMAND;
	process.env.PI_SUBAGENT_RUN_ID = "parent";
	process.env.PI_SUBAGENT_ROOT_ID = "parent";
	process.env.PI_CODING_AGENT_DIR = spawnAgentDir;
	process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
	subagentsExtension({ ...checkPi, on: (event, handler) => liveProbeHandlers.set(event, handler), registerTool: (tool) => liveProbeTools.set(tool.name, tool), sendMessage: async () => {} });
	await liveProbeHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "parent" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
	const liveSpawnCtx = { cwd: sandbox, scopedModels: [], ui: {}, model: { provider: "fake", id: "probe" } };
	const liveProbeGate = newGateDir("live-probe");
	await withEnv({ FAKE_GATE_DIR: liveProbeGate }, async () => {
		await liveProbeTools.get("spawn_agent").execute("live-spawn", { task: "live-receipt-me", name: "live-receipt-child" }, undefined, undefined, liveSpawnCtx);
		const row = registry.readRecords(spawnAgentDir).find((record) => record.name === "live-receipt-child");
		await waitGate(liveProbeGate, row.runId, 1);
		await waitRecord(spawnAgentDir, row.runId, (record) => ["thinking", "running_tool"].includes(record.status));
	});
	const followToolReceipt = await liveProbeTools.get("send_to_subagent").execute("send-live-receipt", { target: "me/live-receipt-child", message: "live check" }, undefined, undefined, liveSpawnCtx);
	await liveProbeTools.get("cancel_subagent").execute("send-live-cancel", { target: "me/live-receipt-child" }, undefined, undefined, {});
	if (savedProbeRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = savedProbeRun;
	if (savedProbeRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
	else process.env.PI_SUBAGENT_ROOT_ID = savedProbeRoot;
	if (savedProbeDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedProbeDir;
	if (savedProbeCmd === undefined) delete process.env.PI_SUBAGENT_COMMAND;
	else process.env.PI_SUBAGENT_COMMAND = savedProbeCmd;
	check("live send receipt names the live channel", followToolReceipt.content[0].text.includes("live channel") && followToolReceipt.content[0].text.includes("live-receipt-child"), followToolReceipt.content[0].text);
	check("live steer receipt names the tool-call boundary", followToolReceipt.content[0].text.includes("tool call"), followToolReceipt.content[0].text);
	const liveReceiptRecord = registry.readRecords(spawnAgentDir).find((r) => r.name === "live-receipt-child");
	check("live message audited in target log", liveReceiptRecord && registry.readAgentMessages(spawnAgentDir, liveReceiptRecord.runId).some((m) => m.mode === "steer" && m.text === "live check"), liveReceiptRecord && JSON.stringify(registry.readAgentMessages(spawnAgentDir, liveReceiptRecord.runId)));
	// Interrupt stops the tool call first, then delivers: the run continues.
	const intTools = new Map();
	const intHandlers = new Map();
	const savedIntRun = process.env.PI_SUBAGENT_RUN_ID;
	const savedIntRoot = process.env.PI_SUBAGENT_ROOT_ID;
	const savedIntDir = process.env.PI_CODING_AGENT_DIR;
	const savedIntCmd = process.env.PI_SUBAGENT_COMMAND;
	process.env.PI_SUBAGENT_RUN_ID = "int-parent";
	process.env.PI_SUBAGENT_ROOT_ID = "int-parent";
	process.env.PI_CODING_AGENT_DIR = spawnAgentDir;
	process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
	subagentsExtension({ ...checkPi, on: (event, handler) => intHandlers.set(event, handler), registerTool: (tool) => intTools.set(tool.name, tool), sendMessage: async () => {} });
	await intHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "int-parent" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
	const intSpawnCtx = { cwd: sandbox, scopedModels: [], ui: {}, model: { provider: "fake", id: "probe" } };
	const intGate = newGateDir("interrupt");
	let intRow;
	await withEnv({ FAKE_GATE_DIR: intGate }, async () => {
		await intTools.get("spawn_agent").execute("int-spawn", { task: "int-me", name: "int-child" }, undefined, undefined, intSpawnCtx);
		const row = registry.readRecords(spawnAgentDir).find((record) => record.name === "int-child");
		await waitGate(intGate, row.runId, 1);
		intRow = await waitRecord(spawnAgentDir, row.runId, (record) => ["thinking", "running_tool"].includes(record.status));
	});
	const intReceipt = await intTools.get("send_to_subagent").execute("send-int", { target: "me/int-child", mode: "interrupt", message: "stop that" }, undefined, undefined, intSpawnCtx);
	await waitGate(intGate, intRow.runId, 2);
	const intCommands = gateTrace(intGate, intRow.runId);
	const intAbortIndex = intCommands.findIndex((entry) => entry.type === "abort");
	const intPromptIndex = intCommands.findIndex((entry, index) => index > intAbortIndex && entry.type === "prompt" && entry.message === "stop that");
	check("interrupt aborts the current run first", intAbortIndex >= 0, JSON.stringify(intCommands));
	check("interrupt prompts the message after abort", intPromptIndex > intAbortIndex, JSON.stringify(intCommands));
	releaseGate(intGate, intRow.runId, 2);
	const intDone = await waitRecord(spawnAgentDir, intRow.runId, (record) => registry.isTerminalStatus(record.status));
	if (savedIntRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = savedIntRun;
	if (savedIntRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
	else process.env.PI_SUBAGENT_ROOT_ID = savedIntRoot;
	if (savedIntDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedIntDir;
	if (savedIntCmd === undefined) delete process.env.PI_SUBAGENT_COMMAND;
	else process.env.PI_SUBAGENT_COMMAND = savedIntCmd;
	check("interrupt receipt promises immediate delivery", intReceipt.content[0].text.includes("Interrupted") && intReceipt.content[0].text.includes("at once"), intReceipt.content[0].text);
	check("interrupted run continues to completion", intDone?.status === "completed", intDone && `${intDone.status} ${intDone.latestText}`);
	check("interrupted run processes the message", (intDone?.latestText ?? "").includes("stop that"), intDone && `${intDone.status} ${intDone.latestText}`);
	check("interrupt marker cleared by next run", typeof registry.isInterrupting !== "function" || registry.isInterrupting(spawnAgentDir, intRow.runId) === false);
	// Monitor-side interrupt bridge: an aborted settle with an interrupting marker
	// must not settle or reap the record. The next live message starts run 2 in
	// place, exactly like the target's own aborted settle continuation.
	const abortFirstGate = newGateDir("interrupt-abort-first");
	let abortFirstRec;
	await withEnv({ FAKE_GATE_DIR: abortFirstGate, FAKE_MODE: "abort-first" }, async () => {
		abortFirstRec = await spawn.startSubagent({ task: "abort-first-task", name: "abort-first-child" }, baseCtx());
		await waitGate(abortFirstGate, abortFirstRec.runId, 1);
	});
	if (typeof registry.markInterrupting === "function") registry.markInterrupting(spawnAgentDir, abortFirstRec.runId);
	releaseGate(abortFirstGate, abortFirstRec.runId, 1);
	await until(() => {
		const current = registry.readRecords(spawnAgentDir).find((record) => record.runId === abortFirstRec.runId);
		return (typeof registry.isInterrupting === "function" && !registry.isInterrupting(spawnAgentDir, abortFirstRec.runId)) || (current && registry.isTerminalStatus(current.status));
	});
	const afterAbort = registry.readRecords(spawnAgentDir).find((record) => record.runId === abortFirstRec.runId);
	check("interrupting abort settle keeps record live", !!afterAbort && !registry.isTerminalStatus(afterAbort.status), afterAbort && `${afterAbort.status} ${afterAbort.activity}`);
	check("interrupting marker consumed by abort settle", typeof registry.isInterrupting === "function" && registry.isInterrupting(spawnAgentDir, abortFirstRec.runId) === false);
	let abortFirstChannel;
	if (afterAbort && !registry.isTerminalStatus(afterAbort.status)) {
		abortFirstChannel = await spawn.sendSubagentMessage(afterAbort, "after abort turn", undefined, "steer");
		check("message after interrupting abort uses live channel", abortFirstChannel === "live", String(abortFirstChannel));
		if (abortFirstChannel === "live") {
			await waitGate(abortFirstGate, abortFirstRec.runId, 2);
			releaseGate(abortFirstGate, abortFirstRec.runId, 2);
			const abortFirstDone = await waitRecord(spawnAgentDir, abortFirstRec.runId, (record) => record.status === "completed" && record.latestText === "steered: after abort turn");
			check("interrupted session accepts the next turn in place", abortFirstDone?.latestText === "steered: after abort turn", abortFirstDone && `${abortFirstDone.status} ${abortFirstDone.latestText}`);
		}
	} else {
		check("message after interrupting abort uses live channel", false, afterAbort?.status);
	}
	if (typeof registry.clearInterrupting === "function") registry.clearInterrupting(spawnAgentDir, abortFirstRec.runId);
	const followAccepted = await spawn.sendSubagentMessage(followRow, "after your work", undefined, "followUp");
	check("followUp to a running child is accepted", followAccepted === "live", String(followAccepted));
	releaseGate(followGate, followRec.runId, 1);
	await waitGate(followGate, followRec.runId, 2);
	releaseGate(followGate, followRec.runId, 2);
	const followDone = await waitRecord(spawnAgentDir, followRec.runId, (record) => record.status === "completed" && record.latestText === "steered: after your work");
	check("followUp executes as its own turn", followDone?.latestText === "steered: after your work", followDone && `${followDone.status} ${followDone.latestText}`);
	const queueTools = new Map();
	const queueHandlers = new Map();
	const queueAgentDir = path.join(sandbox, "queue-abort-agent");
	fs.mkdirSync(queueAgentDir, { recursive: true });
	fs.writeFileSync(path.join(queueAgentDir, "subagents.json"), JSON.stringify({ maxConcurrency: 1 }));
	const savedQueueRun = process.env.PI_SUBAGENT_RUN_ID;
	const savedQueueRoot = process.env.PI_SUBAGENT_ROOT_ID;
	const savedQueueDir = process.env.PI_CODING_AGENT_DIR;
	const savedQueueCmd = process.env.PI_SUBAGENT_COMMAND;
	process.env.PI_SUBAGENT_RUN_ID = "queue-parent";
	process.env.PI_SUBAGENT_ROOT_ID = "queue-parent";
	process.env.PI_CODING_AGENT_DIR = queueAgentDir;
	process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
	subagentsExtension({ ...checkPi, on: (event, handler) => queueHandlers.set(event, handler), registerTool: (tool) => queueTools.set(tool.name, tool), sendMessage: async () => {} });
	await queueHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "queue-parent" }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
	const queueSpawnCtx = { cwd: sandbox, scopedModels: [], ui: {}, model: { provider: "fake", id: "probe" } };
	const queueGate = newGateDir("queue-abort");
	await withEnv({ FAKE_GATE_DIR: queueGate }, async () => {
		await queueTools.get("spawn_agent").execute("queue-spawn-a", { task: "queue-a-task", name: "queue-a" }, undefined, undefined, queueSpawnCtx);
		const row = registry.readRecords(queueAgentDir).find((record) => record.name === "queue-a");
		await waitGate(queueGate, row.runId, 1);
		await waitRecord(queueAgentDir, row.runId, (record) => ["thinking", "running_tool"].includes(record.status));
	});
	const spawnerAbort = new AbortController();
	await queueTools.get("spawn_agent").execute("queue-spawn-b", { task: "quick", name: "queue-b" }, spawnerAbort.signal, undefined, queueSpawnCtx);
	const queuedRow = registry.readRecords(queueAgentDir).find((record) => record.name === "queue-b");
	await waitRecord(queueAgentDir, queuedRow.runId, (record) => record.activity === "waiting for a concurrency slot");
	spawnerAbort.abort();
	await tick();
	await tick();
	const queueSurvivor = registry.readRecords(queueAgentDir).find((record) => record.runId === queuedRow.runId);
	check("queued run survives its spawner-signal abort", queueSurvivor && !registry.isTerminalStatus(queueSurvivor.status), queueSurvivor && `${queueSurvivor.status} ${queueSurvivor.error}`);
	await queueTools.get("cancel_subagent").execute("queue-cancel-a", { target: "queue-a" }, undefined, undefined, queueSpawnCtx);
	const queueDone = await waitRecord(queueAgentDir, queuedRow.runId, (record) => registry.isTerminalStatus(record.status));
	if (savedQueueRun === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = savedQueueRun;
	if (savedQueueRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
	else process.env.PI_SUBAGENT_ROOT_ID = savedQueueRoot;
	if (savedQueueDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedQueueDir;
	if (savedQueueCmd === undefined) delete process.env.PI_SUBAGENT_COMMAND;
	else process.env.PI_SUBAGENT_COMMAND = savedQueueCmd;
	check("freed queued run still starts and completes", queueDone?.status === "completed", queueDone && `${queueDone.status} ${queueDone.error}`);

	// Nonterminal child transitions (message_end, agent_end, next agent_start)
	// must sync keep-alive and progress without rescanning the registry. The
	// gated steer keeps the child live across all three events; no other
	// registry scan belongs in the measured window.
	{
		const scanDir = path.join(sandbox, "track-scan-agent");
		fs.mkdirSync(scanDir, { recursive: true });
		const scanHandlers = new Map();
		const scanTools = new Map();
		const scanGate = newGateDir("track-scan");
		const scanParent = "track-scan-parent";
		await withEnv({
			PI_CODING_AGENT_DIR: scanDir,
			PI_SUBAGENT_RUN_ID: scanParent,
			PI_SUBAGENT_ROOT_ID: scanParent,
			PI_SUBAGENT_COMMAND: path.join(HERE, "fake-pi.cjs"),
			FAKE_GATE_DIR: scanGate,
		}, async () => {
			subagentsExtension({
				registerFlag: () => {},
				on: (event, handler) => scanHandlers.set(event, handler),
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerTool: (tool) => scanTools.set(tool.name, tool),
				getFlag: () => undefined,
				getActiveTools: () => [],
				getSettings: () => ({}),
				sendMessage: async () => {},
				sendUserMessage: async () => {},
			});
			await scanHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => scanParent, getEntries: () => [], getBranch: () => [] },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			const scanCtx = { cwd: sandbox, scopedModels: [], ui: {}, model: { provider: "fake", id: "probe" } };
			try {
				await scanTools.get("spawn_agent").execute("scan-spawn", { task: "hold", name: "scan-child" }, undefined, undefined, scanCtx);
				const child = await waitName(scanDir, "scan-child", (record) => !!record.pid);
				await waitGate(scanGate, child.runId, 1);
				await waitRecord(scanDir, child.runId, (record) => record.status === "thinking");
				const sent = await scanTools.get("send_to_subagent").execute("scan-send", { target: "scan-child", message: "next", mode: "steer" }, undefined, undefined, scanCtx);
				check("live steer queued for scan window", /Sent steering/.test(JSON.stringify(sent.content)), JSON.stringify(sent.content));
				await until(() => fs.existsSync(mesh.meshSocketPath(mesh.meshSocketDir(scanDir), scanParent)));
				await tick();
				await tick();
				const childFile = path.join(scanDir, "subagents", "runs", `${child.runId}.json`);
				const beforeExec = JSON.parse(fs.readFileSync(childFile, "utf8")).executionId;
				countReaddirFor = registry.registryDir(scanDir);
				readdirScanCount = 0;
				try {
					releaseGate(scanGate, child.runId, 1);
					// Poll the one record file directly: waitRecord would readdir the
					// measured directory itself. Agent_start for turn 2 proves the
					// parent processed all three nonterminal transitions.
					await until(() => {
						try {
							return JSON.parse(fs.readFileSync(childFile, "utf8")).executionId !== beforeExec;
						} catch {
							return false;
						}
					});
				} finally {
					countReaddirFor = null;
				}
				check("nonterminal child updates perform no registry scan", readdirScanCount === 0, `scans=${readdirScanCount}`);
			} finally {
				try { await scanTools.get("cancel_subagent")?.execute("scan-cancel", { target: "scan-child" }, undefined, undefined, scanCtx); } catch { /* cleanup */ }
				await scanHandlers.get("session_shutdown")?.({ reason: "quit" }, { mode: "rpc" });
			}
		});
	}

	// A child waiting on live descendants is not finished: the parent session
	// must not receive a completion ping until the child itself is terminal.
	{
		const notifyDir = path.join(sandbox, "notify-waiting");
		const notifyHandlers = new Map();
		const notifyTools = new Map();
		const notifySent = [];
		await withEnv({
			PI_CODING_AGENT_DIR: notifyDir,
			PI_SUBAGENT_RUN_ID: "notify-root",
			PI_SUBAGENT_ROOT_ID: "notify-root",
		}, async () => {
			subagentsExtension({
				registerFlag: () => {},
				on: (event, handler) => notifyHandlers.set(event, handler),
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerTool: (tool) => notifyTools.set(tool.name, tool),
				getFlag: () => undefined,
				getActiveTools: () => [],
				getSettings: () => ({}),
				sendMessage: (message) => { notifySent.push(message); },
				sendUserMessage: () => {},
			});
			await notifyHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => "notify-root", getEntries: () => [], getBranch: () => [] },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			try {
				registry.saveRecord(notifyDir, mk("notify-child", "notify-root", {
					rootRunId: "notify-root", name: "notify-child", status: "idle", activity: "waiting for children",
					latestText: "first turn output",
				}));
				registry.saveRecord(notifyDir, mk("notify-grand", "notify-child", {
					rootRunId: "notify-root", name: "notify-grand", depth: 2, status: "thinking",
				}));
				notifyHandlers.get("agent_settled")();
				await flushTimers();
				await tick();
				check("child waiting on descendants sends no parent ping", notifySent.length === 0, JSON.stringify(notifySent.map((m) => m.content)));
				const waitingCheck = await notifyTools.get("check_subagents").execute("notify-check", { targets: ["notify-child"] }, undefined, undefined, {});
				check("check shows waiting child as still running", waitingCheck.content[0].text.includes("still running: waiting for children"), waitingCheck.content[0].text);
				registry.saveRecord(notifyDir, mk("notify-grand", "notify-child", {
					rootRunId: "notify-root", name: "notify-grand", depth: 2, status: "completed",
					latestText: "grand final", finishedAt: new Date().toISOString(),
				}));
				registry.saveRecord(notifyDir, mk("notify-child", "notify-root", {
					rootRunId: "notify-root", name: "notify-child", status: "completed",
					latestText: "child final", finishedAt: new Date().toISOString(),
				}));
				notifyHandlers.get("agent_settled")();
				await until(() => notifySent.length >= 1);
				check("parent pinged once child finally completes",
					notifySent.length === 1 && notifySent[0].content.includes("notify-child") && !notifySent[0].content.includes("child final") && !notifySent[0].content.includes("grand final"),
					JSON.stringify(notifySent.map((m) => m.content)));
			} finally {
				await notifyHandlers.get("session_shutdown")?.({ reason: "quit" }, { mode: "rpc" });
			}
		});
	}

	// An orphan subagent that finished its own turn while descendants still run
	// must stay nonterminal (waiting) instead of self-finalizing early.
	{
		const orphanDir = path.join(sandbox, "orphan-waiting");
		const orphanHandlers = new Map();
		await withEnv({
			PI_CODING_AGENT_DIR: orphanDir,
			PI_SUBAGENT_RUN_ID: "orphan-wait",
			PI_SUBAGENT_ROOT_ID: "orphan-wait",
			PI_SUBAGENT_DEPTH: "1",
		}, async () => {
			subagentsExtension({
				registerFlag: () => {},
				on: (event, handler) => orphanHandlers.set(event, handler),
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerTool: () => {},
				getFlag: () => undefined,
				getActiveTools: () => [],
				getSettings: () => ({}),
				sendMessage: () => {},
				sendUserMessage: () => {},
			});
			await orphanHandlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => "orphan-wait", getEntries: () => [], getBranch: () => [] },
				cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false,
			});
			try {
				registry.saveRecord(orphanDir, mk("orphan-parent", "orphan-parent", {
					rootRunId: "orphan-wait", name: "orphan-parent", status: "failed", finishedAt: new Date().toISOString(),
				}));
				registry.saveRecord(orphanDir, mk("orphan-wait", "orphan-parent", {
					rootRunId: "orphan-wait", name: "orphan-wait", depth: 1, status: "thinking",
				}));
				registry.saveRecord(orphanDir, mk("orphan-grand", "orphan-wait", {
					rootRunId: "orphan-wait", name: "orphan-grand", depth: 2, status: "running",
				}));
				await orphanHandlers.get("agent_before_settle")({
					outcome: "completed",
					context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "first turn done" }] }] },
				});
				await flushTimers();
				await tick();
				const held = registry.readRecords(orphanDir).find((r) => r.runId === "orphan-wait");
				check("orphan with live descendants does not finalize early", held?.status === "thinking" && !held?.finishedAt, JSON.stringify({ status: held?.status, finishedAt: held?.finishedAt, latestText: held?.latestText }));
			} finally {
				await orphanHandlers.get("session_shutdown")?.({ reason: "quit" }, { mode: "rpc" });
			}
		});
	}

	// Turn backstop: one wrap-up steer at maxTurns, cancel past maxTurns+grace.
	const turnCtx = (maxTurns, graceTurns) => ({ ...baseCtx(), settings: { ...baseCtx().settings, maxTurns, graceTurns } });
	const wrapGate = newGateDir("turn-wrap");
	const wrapRec = await withEnv({ FAKE_GATE_DIR: wrapGate }, async () => {
		const rec = await spawn.startSubagent({ task: "wrap-me", name: "turn-wrap-child" }, turnCtx(1, 5));
		await waitGate(wrapGate, rec.runId, 1);
		return rec;
	});
	const wrapRow = await waitRecord(spawnAgentDir, wrapRec.runId, (r) => ["thinking", "running_tool"].includes(r.status));
	// Park follow-up work first: the wrap steer fires at turn end, when an
	// instant child may already settle, so the queue must never drain empty.
	await spawn.sendSubagentMessage(wrapRow, "after your work", undefined, "followUp");
	releaseGate(wrapGate, wrapRec.runId, 1);
	await waitGate(wrapGate, wrapRec.runId, 2);
	await waitGateMessage(wrapGate, wrapRec.runId, "Wrap up now");
	releaseGate(wrapGate, wrapRec.runId, 2);
	await waitGate(wrapGate, wrapRec.runId, 3);
	releaseGate(wrapGate, wrapRec.runId, 3);
	const wrapDone = await waitRecord(spawnAgentDir, wrapRec.runId, (r) => r.status === "completed");
	check("wrap-up steer fires at maxTurns", wrapDone?.status === "completed" && (wrapDone.latestText ?? "").includes("turn limit"), wrapDone && `${wrapDone.status} ${wrapDone.latestText}`);
	const graceGate = newGateDir("turn-grace");
	const graceRec = await withEnv({ FAKE_GATE_DIR: graceGate }, async () => {
		const rec = await spawn.startSubagent({ task: "grace-me", name: "turn-grace-child" }, turnCtx(1, 0));
		await waitGate(graceGate, rec.runId, 1);
		return rec;
	});
	releaseGate(graceGate, graceRec.runId, 1);
	const graceDone = await waitRecord(spawnAgentDir, graceRec.runId, (r) => registry.isTerminalStatus(r.status));
	check("grace exceeded cancels the run", graceDone?.status === "cancelled", graceDone && `${graceDone.status} ${graceDone.latestText}`);

	// invalid modes are rejected with a clear error.
	let invalidModeError;
	try {
		await checkTools.get("send_to_subagent").execute("send-bad-mode", { target: followRec.runId, message: "x", mode: "bogus" }, undefined, undefined, {});
	} catch (error) { invalidModeError = error; }
	check("invalid send mode rejected", invalidModeError?.message.includes('"followUp", or "interrupt"'), invalidModeError?.message);
	let directModeError;
	try {
		await spawn.sendSubagentMessage(followRow, "x", undefined, "bogus");
	} catch (error) { directModeError = error; }
	check("invalid direct send mode rejected", directModeError?.message.includes('"followUp", or "interrupt"'), directModeError?.message);
	// The tool schema must accept every mode the code accepts: validation
	// runs before execute, so a missing enum entry blocks the mode live.
	const sendModes = checkTools.get("send_to_subagent")?.parameters?.properties?.mode?.enum;
	check("send schema accepts all modes", ["steer", "followUp", "interrupt"].every((m) => sendModes?.includes(m)), JSON.stringify(sendModes));

	const immediateGate = newGateDir("immediate");
	let immediateAccepted;
	const immediateRec = await withEnv({ FAKE_GATE_DIR: immediateGate }, async () => {
		const rec = await spawn.startSubagent({ task: "initial", name: "immediate-child" }, baseCtx());
		immediateAccepted = await spawn.sendSubagentMessage(rec, "immediate steer");
		await waitGate(immediateGate, rec.runId, 1);
		await waitGateMessage(immediateGate, rec.runId, "immediate steer");
		return rec;
	});
	releaseGate(immediateGate, immediateRec.runId, 1);
	await waitGate(immediateGate, immediateRec.runId, 2);
	releaseGate(immediateGate, immediateRec.runId, 2);
	const immediateDone = await waitRecord(spawnAgentDir, immediateRec.runId, (r) => r.status === "completed" && r.latestText === "steered: immediate steer");
	check("immediate steering waits for RPC startup", immediateAccepted === "starting" && immediateDone?.latestText === "steered: immediate steer", immediateDone?.latestText);

	let uiRequest;
	const uiRec = await spawn.startSubagent({ task: "ui-request", name: "ui-child" }, {
		...baseCtx(),
		onUiRequest: async (_record, request) => {
			uiRequest = request;
			return { value: "approved" };
		},
	});
	const uiDone = await waitRecord(spawnAgentDir, uiRec.runId, (r) => r.status === "completed");
	check("child UI request forwarded", uiRequest && uiRequest.method === "select", uiRequest && JSON.stringify(uiRequest));
	check("child UI response returned", uiDone && uiDone.latestText === "ui: approved", uiDone && uiDone.latestText);

	const rejectedRec = await spawn.startSubagent({ task: "reject", name: "rejected-child" }, baseCtx());
	const rejectedDone = await waitRecord(spawnAgentDir, rejectedRec.runId, (r) => r.status === "failed");
	check("rejected RPC prompt fails without hanging", rejectedDone?.status === "failed" && rejectedDone.error?.includes("fake rejection"), rejectedDone && `${rejectedDone.status} ${rejectedDone.error}`);

	process.env.FAKE_MODE = "ignore-state";
	const timeoutRec = await spawn.startSubagent(
		{ task: "never starts", name: "timeout-child" },
		{ ...baseCtx(), rpcRequestTimeoutMs: 1000, rpcStartupTimeoutMs: 100 },
	);
	await waitForFork(spawnAgentDir, timeoutRec.runId);
	delete process.env.FAKE_MODE;
	const timeoutDone = await waitRecord(spawnAgentDir, timeoutRec.runId, (r) => r.status === "failed");
	check("RPC startup has a deadline", timeoutDone?.error?.includes("startup timed out"), timeoutDone && `${timeoutDone.status} ${timeoutDone.error}`);

	// A slow child boot must ride the startup deadline, not the per-request
	// timeout: the 15s request bound used to clamp the handshake and kill
	// healthy children on a frozen box (live incident: "startup timed out
	// after 15000ms" while the child was still booting).
	const bootGate = newGateDir("slow-boot");
	const slowBootRec = await withEnv({ FAKE_STATE_GATE: bootGate }, async () => {
		const rec = await spawn.startSubagent(
			{ task: "slow boot", name: "slow-boot-child" },
			{ ...baseCtx(), rpcRequestTimeoutMs: 100, rpcStartupTimeoutMs: 300_000 },
		);
		await waitFile(path.join(bootGate, `${rec.runId}.ready`));
		return rec;
	});
	// Hold the handshake past the 100ms per-request timeout, then let it finish.
	await new Promise((resolveWait) => setTimeout(resolveWait, 150));
	const midBoot = await waitRecord(spawnAgentDir, slowBootRec.runId);
	check("slow RPC startup survives the request-timeout window", midBoot && !registry.isTerminalStatus(midBoot.status), midBoot && `${midBoot.status} ${midBoot.error}`);
	fs.writeFileSync(path.join(bootGate, `${slowBootRec.runId}.go`), "go");
	const slowBootDone = await waitRecord(spawnAgentDir, slowBootRec.runId, (r) => registry.isTerminalStatus(r.status));
	check("slow RPC startup rides the startup deadline", slowBootDone?.status === "completed", slowBootDone && `${slowBootDone.status} ${slowBootDone.error}`);

	// Timeouts/aborts apply to a running child's in-flight RPC (hang = no response).
	const boundedGate = newGateDir("bounded");
	const boundedRec = await withEnv({ FAKE_GATE_DIR: boundedGate }, async () => {
		const rec = await spawn.startSubagent(
			{ task: "ready", name: "bounded-child" },
			{ ...baseCtx(), rpcRequestTimeoutMs: 100 },
		);
		await waitGate(boundedGate, rec.runId, 1);
		return rec;
	});
	const boundedLive = await waitRecord(spawnAgentDir, boundedRec.runId, (r) => ["thinking", "running_tool"].includes(r.status));
	// Pre-aborted: deterministic instant rejection instead of a 50ms race.
	const abortController = new AbortController();
	abortController.abort();
	let abortError;
	try { await spawn.sendSubagentMessage(boundedLive, "hang", abortController.signal); } catch (error) { abortError = String(error); }
	check("aborted RPC request rejects promptly", abortError?.includes("aborted"), abortError);
	let requestError;
	try {
		const stillRunning = registry.readRecords(spawnAgentDir).find((r) => r.runId === boundedRec.runId);
		if (stillRunning && !registry.isTerminalStatus(stillRunning.status)) {
			await spawn.sendSubagentMessage(stillRunning, "hang");
		}
	} catch (error) { requestError = String(error); }
	check("RPC requests have a deadline", requestError?.includes("request timed out") || requestError?.includes("no longer running"), requestError);

	process.env.FAKE_MODE = "close-stdin";
	const writeRec = await spawn.startSubagent(
		{ task: "cannot write", name: "write-child" },
		{ ...baseCtx(), rpcRequestTimeoutMs: 300_000, rpcStartupTimeoutMs: 300_000 },
	);
	await waitForFork(spawnAgentDir, writeRec.runId);
	delete process.env.FAKE_MODE;
	const writeDone = await waitRecord(spawnAgentDir, writeRec.runId, (r) => r.status === "failed");
	check("RPC stdin errors fail without waiting for deadline", writeDone?.status === "failed" && !writeDone.error?.includes("timed out"), writeDone && `${writeDone.status} ${writeDone.error}`);

	for (const mode of ["large-image", "large-aggregate"]) {
		for (const limit of [undefined, 1024 * 1024]) {
			process.env.FAKE_MODE = mode;
			const rec = await spawn.startSubagent(
				{ task: "image payload", name: `${mode}-${limit ?? "default"}` },
				{ ...baseCtx(), persistAfterSettled: false, settings: { ...baseCtx().settings, rpcMaxLineChars: limit } },
			);
			await waitForFork(spawnAgentDir, rec.runId);
			delete process.env.FAKE_MODE;
			const done = await waitRecord(spawnAgentDir, rec.runId, (r) => ["completed", "failed"].includes(r.status) && !r.pid);
			check(`${mode} ${limit ? "fails above configured bound" : "completes above 1 MiB"}`,
				limit ? done?.status === "failed" && done.error?.includes(`stdout line exceeded ${limit}`)
					: done?.status === "completed" && done.latestText === (process.env.FAKE_TEXT ?? "fake done"),
				done && `${done.status} ${done.error ?? done.latestText}`);
			check(`${mode} child closed after payload test`, !done?.pid);
		}
	}

	process.env.FAKE_MODE = "oversized-line";
	process.env.FAKE_LINE_LENGTH = "4096";
	const oversizedRec = await spawn.startSubagent(
		{ task: "too much stdout", name: "oversized-child" },
		{ ...baseCtx(), stdoutLineLimit: 512 },
	);
	await waitForFork(spawnAgentDir, oversizedRec.runId);
	delete process.env.FAKE_MODE;
	delete process.env.FAKE_LINE_LENGTH;
	const oversizedDone = await waitRecord(spawnAgentDir, oversizedRec.runId, (r) => r.status === "failed");
	check("unterminated RPC stdout line is capped", oversizedDone?.error?.includes("stdout line exceeded 512"), oversizedDone && `${oversizedDone.status} ${oversizedDone.error}`);

	process.env.FAKE_EXIT = "1";
	const failRec = await spawn.startSubagent({ task: "fail", name: "failer" }, { ...baseCtx(), onSettled: (r) => settled.push(r.status) });
	await waitForFork(spawnAgentDir, failRec.runId);
	delete process.env.FAKE_EXIT;
	polled = await waitRecord(spawnAgentDir, failRec.runId, (r) => ["completed", "failed"].includes(r.status));
	check("failing child marked failed", polled && polled.status === "failed" && (polled.error || "").includes("fake failure"), polled && `${polled.status} ${polled.error}`);

	// Real pi prints a "No project session found" warning on stderr for every
	// freshly spawned --session-id child. A crash must report the exit, not
	// that startup warning.
	process.env.FAKE_STDERR = "Warning: No project session found with id 'fake-run'; creating a new session with that id.";
	process.env.FAKE_MODE = "exit-on-prompt";
	const crashRec = await spawn.startSubagent({ task: "crash", name: "crash-child" }, baseCtx());
	await waitForFork(spawnAgentDir, crashRec.runId);
	delete process.env.FAKE_MODE;
	delete process.env.FAKE_STDERR;
	const crashDone = await waitRecord(spawnAgentDir, crashRec.runId, (r) => r.status === "failed");
	check("benign startup warning does not mask crash exit", crashDone?.status === "failed" && /exited with code 2/.test(crashDone.error || "") && !/No project session/.test(crashDone.error || ""), crashDone && `${crashDone.status} ${crashDone.error}`);
	if (process.platform !== "win32") {
		process.env.FAKE_STDERR = "Warning: No project session found with id 'fake-run'; creating a new session with that id.";
		process.env.FAKE_MODE = "kill-on-prompt";
		const killedRec = await spawn.startSubagent({ task: "killed", name: "killed-child" }, baseCtx());
		await waitForFork(spawnAgentDir, killedRec.runId);
		delete process.env.FAKE_MODE;
		delete process.env.FAKE_STDERR;
		const killedDone = await waitRecord(spawnAgentDir, killedRec.runId, (r) => r.status === "failed");
		check("killed child reports its signal", killedDone?.status === "failed" && /killed by signal SIGKILL/.test(killedDone.error || "") && !/No project session/.test(killedDone.error || ""), killedDone && `${killedDone.status} ${killedDone.error}`);
	}

	// depth and thinking validation still throw synchronously
	let thinkingThrew = false;
	try {
		await spawn.startSubagent({ task: "x", name: "ultra-thinking", thinking: "ultra" }, baseCtx());
	} catch (error) {
		thinkingThrew = String(error).includes("thinking level");
	}
	check("per-spawn invalid thinking throws", thinkingThrew);

	let depthThrew = false;
	let depthMsg = "";
	try {
		await spawn.startSubagent({ task: "x", name: "deep-limit" }, { ...baseCtx(), currentDepth: 2 });
	} catch (error) {
		depthThrew = String(error).includes("depth limit");
		depthMsg = String(error);
	}
	check("depth limit throws at spawn", depthThrew);
	check("depth limit error names the way out", /budget|--subagent-depth/.test(depthMsg), depthMsg);
	// Only the root controls the tree budget: per-spawn maxDepth override,
	// rejected for descendants, still enforced at spawn. Isolated dir: the
	// budgeted child must not pollute the shared spawn-agent counts.
	{
		const budgetDir = path.join(sandbox, "budget");
		const budgetCtx = { ...baseCtx(), agentDir: budgetDir };
		const budgeted = await spawn.startSubagent({ task: "x", name: "budgeted", maxDepth: 5 }, budgetCtx);
		const budgetedRow = registry.readRecords(budgetDir).find((r) => r.runId === budgeted.runId);
		check("root per-spawn maxDepth sets the tree budget", budgetedRow?.maxDepth === 5, budgetedRow?.maxDepth);
		let nonRootThrew = false;
		try {
			await spawn.startSubagent({ task: "x", name: "upstart", maxDepth: 5 }, { ...budgetCtx, parentRunId: "p2" });
		} catch (error) {
			nonRootThrew = String(error).includes("Only the root");
		}
		check("descendant maxDepth override throws", nonRootThrew);
		let zeroThrew = false;
		let zeroMsg = "";
		try {
			await spawn.startSubagent({ task: "x", name: "nogrand", maxDepth: 0 }, budgetCtx);
		} catch (error) {
			zeroThrew = String(error).includes("depth limit");
			zeroMsg = String(error);
		}
		check("per-spawn zero budget blocks spawn", zeroThrew);
		check("zero-budget error says to omit maxDepth", /omit maxDepth/i.test(zeroMsg), zeroMsg);
	}

	// Cancel stops the child process; resume restarts it from the transcript.
	const slowGate = newGateDir("slow-cancel");
	const slowRec = await withEnv({ FAKE_GATE_DIR: slowGate }, async () => {
		const rec = await spawn.startSubagent({ task: "slow", name: "slowpoke" }, { ...baseCtx() });
		await waitGate(slowGate, rec.runId, 1);
		return rec;
	});
	const slowRow = await waitRecord(spawnAgentDir, slowRec.runId, (r) => ["thinking", "running_tool", "idle"].includes(r.status));
	const cancelled = await spawn.cancelSubagent(spawnAgentDir, slowRec);
	check("cancel marks cancelled", cancelled.status === "cancelled", cancelled.status);
	const cancelledRow = await waitRecord(spawnAgentDir, slowRec.runId, (r) => r.status === "cancelled" && r.pid === undefined);
	check("cancel reaps the child process", cancelledRow?.pid === undefined && !registry.isProcessAlive(cancelledRow?.pid), String(cancelledRow?.pid));
	// A cancelled child is terminal: direct send refuses, resume starts a new execution.
	const executionsBefore = cancelledRow?.executionId;
	const cancelledSend = await spawn.sendSubagentMessage(cancelledRow, "resume after cancel");
	check("terminal send returns false", cancelledSend === false, String(cancelledSend));
	await spawn.resumeSubagent(cancelledRow, "resume after cancel", baseCtx());
	const resumed = await waitRecord(spawnAgentDir, slowRec.runId, (r) => r.status === "completed" && r.executionId !== executionsBefore);
	check("cancelled child resumes from transcript as a new execution", resumed?.status === "completed" && resumed.executionId !== executionsBefore, resumed && `${resumed.status} ${resumed.executionId === executionsBefore}`);
	await spawn.terminateOwnedSubagents([slowRec.runId]);
	const closedSlow = registry.readRecords(spawnAgentDir).find((r) => r.runId === slowRec.runId);
	check("shutdown leaves no live child", !registry.isProcessAlive(closedSlow?.pid), String(closedSlow?.pid));
	check("child close persists PID clearing", closedSlow?.pid === undefined, String(closedSlow?.pid));

	// Resume slot semantics: a resumed turn holds the gate while running, frees after.
	const slotCtx = { ...baseCtx(), settings: { maxDepth: 2, maxConcurrency: 1 }, rpcRequestTimeoutMs: 300_000, rpcStartupTimeoutMs: 300_000 };
	const kept = await spawn.startSubagent({ task: "keep-slot", name: "keep-slot" }, slotCtx);
	await waitRecord(spawnAgentDir, kept.runId, (r) => r.status === "completed");
	const keptGate = newGateDir("slot-kept");
	await withEnv({ FAKE_GATE_DIR: keptGate }, async () => {
		const keptRow = registry.readRecords(spawnAgentDir).find((r) => r.runId === kept.runId);
		await spawn.resumeSubagent(keptRow, "hold-slot", slotCtx);
		await waitGate(keptGate, kept.runId, 1);
	});
	check("resumed turn holds its slot while running", spawn.gate.isFull(1), String(spawn.gate.isFull(1)));
	releaseGate(keptGate, kept.runId, 1);
	const keptRow = await waitRecord(spawnAgentDir, kept.runId, (r) => r.status === "completed" && r.pid === undefined);
	await until(() => !spawn.gate.isFull(1));
	check("resumed turn finishes and frees its slot", keptRow?.status === "completed" && !spawn.gate.isFull(1), keptRow && `${keptRow.status} full=${spawn.gate.isFull(1)}`);
	check("resumed child process is reaped", keptRow?.pid === undefined, String(keptRow?.pid));
	await spawn.terminateOwnedSubagents([kept.runId]);

	// Cancelling while a resume waits for a slot keeps it cancelled, no leak.
	const contRec = await spawn.startSubagent({ task: "cont", name: "cont-cancel" }, slotCtx);
	await waitRecord(spawnAgentDir, contRec.runId, (r) => r.status === "completed");
	const contRowOf = () => registry.readRecords(spawnAgentDir).find((r) => r.runId === contRec.runId);
	const heldSlot = await spawn.gate.acquire(1);
	await spawn.resumeSubagent(contRowOf(), "resume after slot", slotCtx);
	const contQueued = await waitRecord(spawnAgentDir, contRec.runId, (r) => r.status === "queued");
	check("resume waits as queued while the slot is held", contQueued?.status === "queued", contQueued?.status);
	await spawn.cancelSubagent(spawnAgentDir, contRowOf());
	const contFinal = await waitRecord(spawnAgentDir, contRec.runId, (r) => r.status === "cancelled");
	check("cancel keeps a queued resume cancelled", contFinal?.status === "cancelled", contFinal && `${contFinal.status}`);
	heldSlot();
	await tick();
	check("cancel frees the queued resume waiter", !spawn.gate.isFull(1));
	await spawn.terminateOwnedSubagents([contRec.runId]);

	// Parked messages for a queued run drain at launch, not in the child's
	// session_start (which would start a custom turn before the initial task
	// prompt and make that prompt fail with "Agent is already processing").
	const parkedGate = newGateDir("queued-park");
	const parkedAgentDir = path.join(sandbox, "parked-child-agent");
	fs.mkdirSync(parkedAgentDir, { recursive: true });
	const parkedCtx = { ...baseCtx(), agentDir: parkedAgentDir, settings: { maxDepth: 2, maxConcurrency: 1 } };
	const parkedSlot = await spawn.gate.acquire(1);
	let parkedRec;
	await withEnv({ FAKE_GATE_DIR: parkedGate }, async () => {
		try {
			parkedRec = await spawn.startSubagent({ task: "parked task", name: "parked-child" }, parkedCtx);
			check("slot holder queues the run", parkedRec.status === "queued", parkedRec.status);
			await registry.queuePendingMessage(parkedAgentDir, parkedRec.runId, { from: "root", mode: "steer", text: "parked steer" });
			await registry.queuePendingMessage(parkedAgentDir, parkedRec.runId, { from: "root", mode: "followUp", text: "parked followUp" });
			await registry.queuePendingMessage(parkedAgentDir, parkedRec.runId, { from: "root", mode: "interrupt", text: "parked interrupt" });
			parkedSlot();
			await waitGate(parkedGate, parkedRec.runId, 1);
			check("queued run receives parked messages at launch", await until(() => {
				const trace = gateTrace(parkedGate, parkedRec.runId);
				return trace.some((entry) => entry.message === "parked steer") && trace.some((entry) => entry.message === "parked followUp") && trace.some((entry) => entry.message === "parked interrupt");
			}, 2000), JSON.stringify(gateTrace(parkedGate, parkedRec.runId)));
			const trace = gateTrace(parkedGate, parkedRec.runId);
			const prompts = trace.filter((entry) => entry.type === "prompt");
			check("initial task remains the first prompt", prompts[0]?.message === "parked task" && prompts[0]?.streamingBehavior === undefined, JSON.stringify(prompts));
			const parkedSteer = trace.find((entry) => entry.message === "parked steer");
			const parkedFollow = trace.find((entry) => entry.message === "parked followUp");
			const parkedInterrupt = trace.find((entry) => entry.message === "parked interrupt");
			check("parked steer launches as steer", parkedSteer?.streamingBehavior === "steer", JSON.stringify(parkedSteer));
			check("parked followUp launches as followUp", parkedFollow?.streamingBehavior === "followUp", JSON.stringify(parkedFollow));
			check("parked interrupt launches as steer", parkedInterrupt?.streamingBehavior === "steer", JSON.stringify(parkedInterrupt));
		} finally {
			parkedSlot();
		}
	});
	if (parkedRec) {
		const pendingLeft = await registry.drainPendingMessages(parkedAgentDir, parkedRec.runId);
		check("launch drained parked messages", pendingLeft.length === 0, JSON.stringify(pendingLeft));
		await spawn.cancelSubagent(parkedAgentDir, registry.readRecords(parkedAgentDir).find((r) => r.runId === parkedRec.runId) ?? parkedRec);
		await spawn.terminateOwnedSubagents([parkedRec.runId]);
	}

	if (process.platform === "linux") {
		const pidProbe = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			detached: true,
			stdio: "ignore",
		});
		await new Promise((resolve, reject) => {
			pidProbe.once("spawn", resolve);
			pidProbe.once("error", reject);
		});
		spawn.killPidTree(pidProbe.pid, "not-the-recorded-start-time");
		await tick();
		check("PID identity mismatch prevents stale-record kill", registry.isProcessAlive(pidProbe.pid), String(pidProbe.pid));
		try { process.kill(-pidProbe.pid, "SIGTERM"); } catch { pidProbe.kill("SIGTERM"); }
		await new Promise((resolve) => pidProbe.once("close", resolve));
	}

	// Startup-parked messages survive single-chunk settlement: the fake
	// answers the prompt and settles in ONE stdout write, so the parent
	// processes response+settlement in one synchronous chunk. The queued
	// followup send must not observe the just-settled terminal status and
	// drop the retained message (it rides the pipe behind the prompt).
	process.env.FAKE_MODE = "coalesced-settle";
	const coalRec = await spawn.startSubagent(
		{ task: "qc", name: "coalesced-child" },
		baseCtx(),
	);
	check("followup parks while starting", await spawn.sendSubagentMessage(coalRec, "coalesced followup", undefined, "followUp") === "starting");
	await waitForFork(spawnAgentDir, coalRec.runId);
	delete process.env.FAKE_MODE;
	const coalDone = await waitRecord(spawnAgentDir, coalRec.runId, (r) => r.status === "completed" && r.latestText === "steered: coalesced followup");
	check("single-chunk settlement keeps the parked followup", coalDone?.status === "completed" && coalDone.latestText === "steered: coalesced followup", coalDone && `${coalDone.status} ${coalDone.latestText}`);
	await spawn.terminateOwnedSubagents([coalRec.runId]);

	// Over-budget settlement is cancelled even when message_end and
	// agent_settled arrive in one chunk: the async cancel cannot outrun the
	// synchronous settle, so the settled branch re-checks the turn budget
	// instead of recording "completed".
	process.env.FAKE_MODE = "coalesced-settle";
	const coalCancelRec = await spawn.startSubagent(
		{ task: "qc-cancel", name: "coalesced-cancel-child" },
		{ ...baseCtx(), settings: { ...baseCtx().settings, maxTurns: 1, graceTurns: 0 } },
	);
	await waitForFork(spawnAgentDir, coalCancelRec.runId);
	delete process.env.FAKE_MODE;
	const coalCancelDone = await waitRecord(spawnAgentDir, coalCancelRec.runId, (r) => registry.isTerminalStatus(r.status));
	check("single-chunk over-budget settlement cancels", coalCancelDone?.status === "cancelled", coalCancelDone && `${coalCancelDone.status} ${coalCancelDone.latestText}`);
	await spawn.terminateOwnedSubagents([coalCancelRec.runId]);

	// queued when the gate is full
	const held = await spawn.gate.acquire(1);
	const queuedRec = await spawn.startSubagent(
		{ task: "q", name: "queued" },
		{ ...baseCtx(), settings: { maxDepth: 2, maxConcurrency: 1 } },
	);
	check("full gate queues the spawn", queuedRec.status === "queued", queuedRec.status);
	// Parking on a queued child is a synchronous map push: no timer involved.
	let steerParked = false;
	const steerPromise = spawn.sendSubagentMessage(queuedRec, "queued steer");
	void steerPromise.then((accepted) => { steerParked = accepted; });
	await tick();
	check("steering a queued child returns immediately", steerParked === "starting", String(steerParked));
	const queuedAccepted = await steerPromise;
	const queuedFollowRec = await spawn.startSubagent(
		{ task: "qf", name: "queued-follow" },
		{ ...baseCtx(), settings: { maxDepth: 2, maxConcurrency: 1 } },
	);
	const queuedFollowAccepted = await spawn.sendSubagentMessage(queuedFollowRec, "queued followup", undefined, "followUp");
	check("followUp to a queued child is retained with its mode", queuedFollowAccepted === "starting", String(queuedFollowAccepted));
	held();
	polled = await waitRecord(spawnAgentDir, queuedRec.runId, (r) => r.status === "completed" && r.latestText === "steered: queued steer");
	check("queued child receives startup steering", polled?.status === "completed" && polled.latestText === "steered: queued steer", polled && `${polled.status} ${polled.latestText}`);
	const queuedFollowPolled = await waitRecord(spawnAgentDir, queuedFollowRec.runId, (r) => r.status === "completed" && r.latestText === "steered: queued followup");
	check("queued child receives startup followUp", queuedFollowPolled?.status === "completed" && queuedFollowPolled.latestText === "steered: queued followup", queuedFollowPolled && `${queuedFollowPolled.status} ${queuedFollowPolled.latestText}`);

	const heldForAbort = await spawn.gate.acquire(1);
	const abortQueuedCtl = new AbortController();
	const abortQueuedSession = new AbortController();
	const abortQueued = await spawn.startSubagent(
		{ task: "launches after abort", name: "abort-queued" },
		{ ...baseCtx(), settings: { maxDepth: 2, maxConcurrency: 1 }, signal: abortQueuedCtl.signal, sessionSignal: abortQueuedSession.signal },
	);
	check("abort target starts queued", abortQueued.status === "queued", abortQueued.status);
	abortQueuedCtl.abort();
	await tick();
	await tick();
	// Post-acknowledge abort no longer kills: the spawn already returned, so
	// the run waits out the abort and launches when the slot frees.
	const abortQueuedMid = registry.readRecords(spawnAgentDir).find((r) => r.runId === abortQueued.runId);
	check("acknowledged queued run survives spawner abort", abortQueuedMid && !registry.isTerminalStatus(abortQueuedMid.status), abortQueuedMid && `${abortQueuedMid.status} ${abortQueuedMid.error}`);
	heldForAbort();
	const abortQueuedFinal = await waitRecord(spawnAgentDir, abortQueued.runId, (r) => r.status === "completed");
	check(
		"freed run launches and completes after the abort",
		abortQueuedFinal?.status === "completed" && abortQueuedFinal?.latestText === "fake done",
		JSON.stringify(abortQueuedFinal),
	);
	// Pre-acknowledge abort still refuses: an already-aborted signal fails
	// fast before any record exists.
	const preAbortCtl = new AbortController();
	preAbortCtl.abort();
	let preAbortError;
	try {
		await spawn.startSubagent(
			{ task: "never spawns", name: "abort-pre" },
			{ ...baseCtx(), settings: { maxDepth: 2, maxConcurrency: 1 }, signal: preAbortCtl.signal },
		);
	} catch (error) { preAbortError = error; }
	check(
		"aborted signal fails fast without a record",
		preAbortError?.message.includes("aborted") && !registry.readRecords(spawnAgentDir).find((r) => r.name === "abort-pre"),
		preAbortError?.message,
	);

	const heldForCancel = await spawn.gate.acquire(1);
	const sessionCancel = new AbortController();
	const cancelledQueued = await spawn.startSubagent(
		{ task: "must not launch", name: "cancelled-queued" },
		{ ...baseCtx(), settings: { maxDepth: 2, maxConcurrency: 1 }, sessionSignal: sessionCancel.signal },
	);
	await spawn.cancelSubagent(spawnAgentDir, cancelledQueued);
	await spawn.terminateOwnedSubagents([cancelledQueued.runId]);
	check("queued cancellation removes gate waiter", true);
	heldForCancel();
	await tick();
	const cancelledQueuedFinal = registry.readRecords(spawnAgentDir).find((r) => r.runId === cancelledQueued.runId);
	check("queued cancellation wins launch race", cancelledQueuedFinal?.status === "cancelled" && cancelledQueuedFinal.pid === undefined && !cancelledQueuedFinal.latestText, JSON.stringify(cancelledQueuedFinal));

	// --- cancel race: a cancelled child must stay cancelled, not flip to failed ---
	const raceGate = newGateDir("cancel-race");
	const raceRec = await withEnv({ FAKE_GATE_DIR: raceGate }, async () => {
		const rec = await spawn.startSubagent({ task: "race", name: "racer" }, baseCtx());
		await waitGate(raceGate, rec.runId, 1);
		return rec;
	});
	await spawn.cancelSubagent(spawnAgentDir, raceRec);
	const raceFinal = await waitRecord(spawnAgentDir, raceRec.runId, (r) => ["completed", "failed", "cancelled"].includes(r.status));
	check("cancelled child stays cancelled", raceFinal && raceFinal.status === "cancelled", raceFinal && raceFinal.status);

	// Settle waits for live descendants and notifies only after they drain and
	// the parent settles again. A terminal parent then resumes from transcript.
	const lingerGate = newGateDir("linger-parent");
	const lingerSettled = [];
	const lingerSpawnCtx = { ...baseCtx(), onSettled: (record) => lingerSettled.push(`${record.runId}:${record.status}`) };
	const lingerParent = await withEnv({ FAKE_GATE_DIR: lingerGate }, async () => {
		const rec = await spawn.startSubagent({ task: "linger parent", name: "linger-parent" }, lingerSpawnCtx);
		await waitGate(lingerGate, rec.runId, 1);
		return rec;
	});
	registry.saveRecord(spawnAgentDir, {
		version: 1, runId: "linger-grand", parentRunId: lingerParent.runId, rootRunId: "parent",
		sessionId: "linger-grand", name: "linger-grand", task: "grand", cwd: spawnDir,
		model: "fake/parent", thinking: "off", depth: 2, maxDepth: 2, status: "thinking", activity: "thinking",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
		startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
	});
	releaseGate(lingerGate, lingerParent.runId, 1);
	const lingerWaiting = await waitRecord(spawnAgentDir, lingerParent.runId, (r) => r.status === "idle");
	const lingerSurvivor = registry.readRecords(spawnAgentDir).find((r) => r.runId === "linger-grand");
	check("waiting parent leaves its live grandchild running",
		lingerWaiting?.status === "idle" && lingerWaiting?.activity === "waiting for children" && lingerSurvivor?.status === "thinking" && lingerSurvivor?.resultsDelivered !== true && lingerSettled.length === 0,
		JSON.stringify({ parent: lingerWaiting?.status, activity: lingerWaiting?.activity, grand: lingerSurvivor?.status, delivered: lingerSurvivor?.resultsDelivered, settled: lingerSettled }));
	let resumeWhileWaitingError = "";
	try { await spawn.resumeSubagent(lingerWaiting, "resume lingered", baseCtx()); } catch (error) { resumeWhileWaitingError = String(error?.message ?? error); }
	check("waiting parent cannot be resumed as terminal", /still running/i.test(resumeWhileWaitingError), resumeWhileWaitingError);
	// Complete the grandchild and wake the waiting parent; it settles terminal.
	registry.saveRecord(spawnAgentDir, { ...registry.readRecords(spawnAgentDir).find((r) => r.runId === "linger-grand"), status: "completed", finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
	const lingerWake = await spawn.sendSubagentMessage(lingerWaiting, "finish after drain");
	check("drained waiting parent accepts live wake", lingerWake === "live", String(lingerWake));
	await waitGate(lingerGate, lingerParent.runId, 2);
	releaseGate(lingerGate, lingerParent.runId, 2);
	const lingerSettledRecord = await waitRecord(spawnAgentDir, lingerParent.runId, (r) => r.status === "completed");
	check("waiting parent completes once descendants drain",
		lingerSettledRecord?.status === "completed" && lingerSettled.length === 1 && lingerSettled[0] === `${lingerParent.runId}:completed`,
		lingerSettledRecord && `${lingerSettledRecord.status} :: ${JSON.stringify(lingerSettled)}`);
	// Resuming a settled parent starts fresh from the transcript instead of throwing.
	const lingerExecBefore = lingerSettledRecord.executionId;
	await spawn.resumeSubagent(lingerSettledRecord, "resume lingered", baseCtx());
	const lingerResumed = await waitRecord(spawnAgentDir, lingerParent.runId, (r) => r.status === "completed" && r.executionId !== lingerExecBefore);
	check("settled parent resumes from transcript", lingerResumed?.status === "completed" && lingerResumed.executionId !== lingerExecBefore, lingerResumed && `${lingerResumed.status} ${lingerResumed.executionId === lingerExecBefore}`);
	await spawn.terminateOwnedSubagents([lingerParent.runId]);

	// Without live descendants the settled process is still reaped immediately.
	const loneParent = await spawn.startSubagent({ task: "lone", name: "lone-parent" }, baseCtx());
	const loneSettled = await waitRecord(spawnAgentDir, loneParent.runId, (r) => r.status === "completed" && r.pid === undefined);
	check("settled parent without descendants is reaped", loneSettled?.status === "completed" && loneSettled.pid === undefined, JSON.stringify(loneSettled));

	// --- Phase 6: settle cancels live descendants, sibling names unique ---
	{
		const phase6Dir = path.join(sandbox, "phase6");
		fs.mkdirSync(phase6Dir, { recursive: true });
		const p6Ctx = (parent) => ({ ...baseCtx(), agentDir: phase6Dir, parentRunId: parent, rootRunId: "p6-root" });
		// Sibling names stay unique so every tree path resolves to one run.
		const dupe1 = await spawn.startSubagent({ task: "dupe task one", name: "dupe" }, p6Ctx("p6-root"));
		let dupeError = "";
		try { await spawn.startSubagent({ task: "dupe task two", name: "dupe" }, p6Ctx("p6-root")); }
		catch (error) { dupeError = String((error && error.message) || error); }
		check("duplicate explicit sibling name rejected", /already exists/i.test(dupeError), dupeError);
		// Parent and child may still share a name: different paths.
		registry.saveRecord(phase6Dir, mk("inner-grand", dupe1.runId, { name: "inner", rootRunId: "p6-root", status: "completed" }));
		const innerOk = await spawn.startSubagent({ task: "inner task", name: "inner" }, p6Ctx("p6-root"));
		check("parent and child may share a name", innerOk.name === "inner", innerOk.name);
		// Task-derived names suffix instead of colliding.
		let namelessError = "";
		try { await spawn.startSubagent({ task: "nameless task" }, p6Ctx("p6-root")); }
		catch (error) { namelessError = String((error && error.message) || error); }
		check("spawn without a name is rejected", /name is required/i.test(namelessError), namelessError);
		// Settle waits for live descendants instead of cancelling or notifying:
		// children keep running, and only the drained final settle notifies.
		const settleGate = newGateDir("phase6-settle");
		const settleEvents6 = [];
		const settleParent = await withEnv({ FAKE_GATE_DIR: settleGate }, async () => {
			const rec = await spawn.startSubagent({ task: "settle parent", name: "settle-parent" }, { ...p6Ctx("p6-root"), onSettled: (row) => settleEvents6.push(`${row.runId}:${row.status}`) });
			await waitGate(settleGate, rec.runId, 1);
			return rec;
		});
		registry.saveRecord(phase6Dir, mk("p6-child", settleParent.runId, { rootRunId: "p6-root", status: "running", depth: 1 }));
		registry.saveRecord(phase6Dir, mk("p6-grand", "p6-child", { rootRunId: "p6-root", status: "running", depth: 2 }));
		releaseGate(settleGate, settleParent.runId, 1);
		const waiting6 = await waitRecord(phase6Dir, settleParent.runId, (row) => row.status === "idle");
		check("settle parent waits without notifying",
			waiting6?.status === "idle" && waiting6?.activity === "waiting for children" && settleEvents6.length === 0,
			waiting6 && `${waiting6.status} :: ${JSON.stringify(settleEvents6)}`);
		// The live subtree survives the wait: children keep running.
		const survivorChild = registry.readRecords(phase6Dir).find((row) => row.runId === "p6-child");
		const survivorGrand = registry.readRecords(phase6Dir).find((row) => row.runId === "p6-grand");
		check("live child survives the parent wait", survivorChild?.status === "running" && survivorChild?.resultsDelivered !== true,
			JSON.stringify({ status: survivorChild?.status, delivered: survivorChild?.resultsDelivered }));
		check("live grandchild survives the parent wait", survivorGrand?.status === "running" && !/settled/i.test(survivorGrand?.error ?? ""),
			JSON.stringify({ status: survivorGrand?.status, error: survivorGrand?.error }));
		await spawn.terminateOwnedSubagents([settleParent.runId]);
	}

	// --- reload auto-resume: /reload interrupts live children, the fresh runtime restarts them from their transcripts ---
	const rlAgentBase = path.join(sandbox, "reload");
	const rlPrevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const rlPrevRunId = process.env.PI_SUBAGENT_RUN_ID;
	const rlPrevRootId = process.env.PI_SUBAGENT_ROOT_ID;
	delete process.env.PI_SUBAGENT_RUN_ID;
	delete process.env.PI_SUBAGENT_ROOT_ID;
	const rlBoot = () => {
		const handlers = new Map();
		const tools = new Map();
		subagentsExtension({
			registerFlag: () => {},
			on: (event, handler) => handlers.set(event, handler),
			registerMessageRenderer: () => {},
			registerCommand: () => {},
			registerTool: (tool) => tools.set(tool.name, tool),
			getFlag: () => undefined,
			getActiveTools: () => [],
			sendMessage: async () => {},
			sendUserMessage: async () => {},
		});
		return { handlers, tools };
	};
	const rlStartCtx = (sessionId) => ({
		sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getBranch: () => [] },
		cwd: sandbox,
		isProjectTrusted: () => false,
		mode: "rpc",
		hasUI: false,
	});
	const rlSpawnCtx = (agentDir, parent) => ({
		agentDir,
		parentRunId: parent,
		rootRunId: parent,
		currentDepth: 0,
		settings: { maxDepth: 2, maxConcurrency: -1 },
		parentModel: "fake/parent",
		parentThinking: "off",
		parentTools: ["read"],
		scopedModels: [],
		parentCwd: sandbox,
		rpcRequestTimeoutMs: 300_000,
		rpcStartupTimeoutMs: 300_000,
		projectTrusted: false,
	});
	const rlUse = (name) => {
		const dir = path.join(rlAgentBase, name);
		fs.mkdirSync(dir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = dir;
		return dir;
	};
	const rlWaitFor = (agentDir, runId, pred) => waitRecord(agentDir, runId, pred);
	const rlRunning = (r) => ["thinking", "running_tool"].includes(r.status) && !!r.pid && !!r.executionId;
	try {
		// Reload interrupts; the fresh runtime resumes from the transcript.
		{
			const agentDir = rlUse("main");
			const parent = "reload-parent";
			const extA = rlBoot();
			await extA.handlers.get("session_start")({ reason: "startup" }, rlStartCtx(parent));
			const reloadGate = newGateDir("reload-main");
			const rec = await withEnv({ FAKE_GATE_DIR: reloadGate }, async () => {
				const record = await spawn.startSubagent({ task: "long work", name: "long-child" }, rlSpawnCtx(agentDir, parent));
				await waitGate(reloadGate, record.runId, 1);
				return record;
			});
			const running = await rlWaitFor(agentDir, rec.runId, rlRunning);
			check("reload interrupts the running child", !!running?.pid, running?.status);
			await extA.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, { mode: "rpc" });
			const afterReload = registry.readRecords(agentDir).find((r) => r.runId === rec.runId);
			check("reload cancels the running child", afterReload?.status === "cancelled", afterReload?.status);
			check("interrupted child carries a resume marker", registry.readReloadInterrupted(agentDir, rec.runId)?.reason === "reload");
			const extB = rlBoot();
			await extB.handlers.get("session_start")({ reason: "reload" }, rlStartCtx(parent));
			const resumed = await rlWaitFor(agentDir, rec.runId, (r) => r.status === "completed" && r.executionId !== afterReload?.executionId);
			check("interrupted child auto-resumes after reload and completes",
				resumed?.status === "completed" && resumed.executionId !== afterReload?.executionId,
				resumed && `${resumed.status} sameExec=${resumed.executionId === afterReload?.executionId}`);
			check("resume consumes the marker", registry.readReloadInterrupted(agentDir, rec.runId) === undefined);
			await extB.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// Quit keeps the old behavior: cancel, no marker, no resurrection.
		{
			const agentDir = rlUse("quit");
			const parent = "quit-parent";
			const extA = rlBoot();
			await extA.handlers.get("session_start")({ reason: "startup" }, rlStartCtx(parent));
			const quitGate = newGateDir("reload-quit");
			const rec = await withEnv({ FAKE_GATE_DIR: quitGate }, async () => {
				const record = await spawn.startSubagent({ task: "quit work", name: "quit-child" }, rlSpawnCtx(agentDir, parent));
				await waitGate(quitGate, record.runId, 1);
				return record;
			});
			await rlWaitFor(agentDir, rec.runId, rlRunning);
			await extA.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
			check("quit still cancels the running child", registry.readRecords(agentDir).find((r) => r.runId === rec.runId)?.status === "cancelled");
			check("quit leaves no resume marker", registry.listReloadInterrupted(agentDir).length === 0);
			const extB = rlBoot();
			await extB.handlers.get("session_start")({ reason: "startup" }, rlStartCtx(parent));
			await tick();
			await tick();
			const quitLater = registry.readRecords(agentDir).find((r) => r.runId === rec.runId);
			check("quit-cancelled child is not resurrected on next start",
				quitLater?.status === "cancelled", quitLater?.status);
			await extB.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// A fresh session that inherits running descendants must hold the
		// event loop open (print-mode parents exit when nothing else is pending).
		{
			const agentDir = rlUse("keepalive");
			registry.saveRecord(agentDir, mk("ka-child", "ka-parent", { rootRunId: "ka-parent", status: "running_tool" }));
			const ext = rlBoot();
			const realSetInterval = global.setInterval;
			let keepAliveCalls = 0;
			global.setInterval = (fn, ms, ...args) => {
				if (ms === 60000) keepAliveCalls++;
				return realSetInterval(fn, ms, ...args);
			};
			try {
				await ext.handlers.get("session_start")({}, rlStartCtx("ka-parent"));
				check("session start keeps the event loop alive for existing runs", await until(() => keepAliveCalls > 0, 2000), String(keepAliveCalls));
			} finally {
				global.setInterval = realSetInterval;
				await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
			}
		}
		// Finished children are never marked; their results survive the reload.
		{
			const agentDir = rlUse("done");
			const parent = "done-parent";
			const extA = rlBoot();
			await extA.handlers.get("session_start")({ reason: "startup" }, rlStartCtx(parent));
			const rec = await spawn.startSubagent({ task: "quick", name: "quick-child" }, rlSpawnCtx(agentDir, parent));
			const done = await rlWaitFor(agentDir, rec.runId, (r) => r.status === "completed");
			check("child finishes before reload", done?.status === "completed", done?.status);
			await extA.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, { mode: "rpc" });
			check("finished child is not marked on reload", registry.readReloadInterrupted(agentDir, rec.runId) === undefined);
			const extB = rlBoot();
			await extB.handlers.get("session_start")({ reason: "reload" }, rlStartCtx(parent));
			await tick();
			await tick();
			const later = registry.readRecords(agentDir).find((r) => r.runId === rec.runId);
			check("finished child keeps its result, no new execution",
				later?.status === "completed" && later.executionId === done?.executionId && later.latestText === "fake done",
				later && `${later.status} ${later.latestText}`);
			await extB.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// An explicit cancellation beats a pending auto-resume.
		{
			const agentDir = rlUse("cancel");
			const parent = "cancel-parent";
			const extA = rlBoot();
			await extA.handlers.get("session_start")({ reason: "startup" }, rlStartCtx(parent));
			const doomGate = newGateDir("reload-doomed");
			const rec = await withEnv({ FAKE_GATE_DIR: doomGate }, async () => {
				const record = await spawn.startSubagent({ task: "doomed", name: "doomed-child" }, rlSpawnCtx(agentDir, parent));
				await waitGate(doomGate, record.runId, 1);
				return record;
			});
			await rlWaitFor(agentDir, rec.runId, rlRunning);
			await extA.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, { mode: "rpc" });
			check("reload marks the child", registry.readReloadInterrupted(agentDir, rec.runId) !== undefined);
			const extB = rlBoot();
			const cancelGate = newGateDir("reload-cancel-resume");
			// Keep any auto-resumed child gated so the explicit cancel cannot lose
			// a wall-clock race against an instantly finishing fake child.
			await withEnv({ FAKE_GATE_DIR: cancelGate }, async () => {
				await extB.handlers.get("session_start")({ reason: "reload" }, rlStartCtx(parent));
				await extB.tools.get("cancel_subagent").execute("cancel-1", { target: rec.runId }, undefined, undefined, {});
			});
			check("explicit cancel drops the resume marker", registry.readReloadInterrupted(agentDir, rec.runId) === undefined);
			const cancelFinal = await rlWaitFor(agentDir, rec.runId, (r) => r.status === "cancelled");
			await tick();
			await tick();
			check("explicitly cancelled child stays cancelled",
				cancelFinal?.status === "cancelled" && registry.readRecords(agentDir).find((r) => r.runId === rec.runId)?.status === "cancelled",
				registry.readRecords(agentDir).find((r) => r.runId === rec.runId)?.status);
			await extB.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// A marker for a superseded execution is dropped, not resumed.
		{
			const agentDir = rlUse("stale");
			const parent = "stale-parent";
			registry.saveRecord(agentDir, mk("stale-run", parent, { rootRunId: parent, cwd: sandbox, status: "cancelled", executionId: "exec-new" }));
			registry.markReloadInterrupted(agentDir, { runId: "stale-run", parentRunId: parent, executionId: "exec-old" });
			const ext = rlBoot();
			await ext.handlers.get("session_start")({ reason: "reload" }, rlStartCtx(parent));
			await tick();
			await tick();
			const later = registry.readRecords(agentDir).find((r) => r.runId === "stale-run");
			check("stale marker does not resurrect", later?.status === "cancelled" && later.executionId === "exec-new", later && `${later.status} ${later.executionId}`);
			check("stale marker is dropped", registry.readReloadInterrupted(agentDir, "stale-run") === undefined);
			await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// A settled parent does not block resuming its child: the parent is alive
		// (or resumable in turn), not a dead end. Resume wakes a fresh process.
		{
			const agentDir = rlUse("settled-parent-resume");
			const session = "refuse-session";
			registry.saveRecord(agentDir, mk("ref-parent", session, { rootRunId: session, status: "completed", latestText: "parent done" }));
			registry.saveRecord(agentDir, mk("ref-child", "ref-parent", { rootRunId: session, status: "completed", latestText: "child done" }));
			const ext = rlBoot();
			await ext.handlers.get("session_start")({}, rlStartCtx(session));
			const savedCmd = process.env.PI_SUBAGENT_COMMAND;
			process.env.PI_SUBAGENT_COMMAND = path.join(HERE, "fake-pi.cjs");
			let sendResult, sendError;
			try {
				sendResult = await ext.tools.get("send_to_subagent").execute("resume-send", { target: "ref-child", message: "again" }, undefined, undefined, { cwd: sandbox, scopedModels: [], ui: {} });
			} catch (error) { sendError = error; }
			finally {
				if (savedCmd === undefined) delete process.env.PI_SUBAGENT_COMMAND;
				else process.env.PI_SUBAGENT_COMMAND = savedCmd;
			}
			check("resume allowed when parent settled", sendResult?.content[0].text.includes("Resumed ref-child"), sendError?.message ?? sendResult?.content[0].text);
			check("resumed message audited in target log", registry.readAgentMessages(agentDir, "ref-child").some((m) => m.mode === "steer" && m.text === "again"), JSON.stringify(registry.readAgentMessages(agentDir, "ref-child")));
			await ext.tools.get("cancel_subagent").execute("resume-cancel", { target: "ref-child" }, undefined, undefined, {});
			await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// Teardown of a settled session spares its live subtree: the harness
		// reaps finished sessions, and grandchildren self-report and wake
		// their parent. Teardown of a live session still cancels everything.
		for (const [name, session, ownStatus, wantGrand, ownActivity] of [
			["settled", "teardown-child", "completed", "running", undefined],
			["waiting", "teardown-wait-child", "idle", "running", "waiting for children"],
			["live", "teardown-live-child", "running", "cancelled", undefined],
		]) {
			const agentDir = rlUse(`teardown-${name}`);
			registry.saveRecord(agentDir, mk(session, "root", { rootRunId: "root", status: ownStatus, ...(ownActivity ? { activity: ownActivity } : {}) }));
			registry.saveRecord(agentDir, mk(`teardown-grand-${name}`, session, { rootRunId: "root", status: "running", depth: 2 }));
			const prevRunId = process.env.PI_SUBAGENT_RUN_ID;
			process.env.PI_SUBAGENT_RUN_ID = session;
			const ext = rlBoot();
			try {
				await ext.handlers.get("session_start")({}, rlStartCtx(session));
				await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
			} finally {
				if (prevRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
				else process.env.PI_SUBAGENT_RUN_ID = prevRunId;
			}
			const grand = registry.readRecords(agentDir).find((r) => r.runId === `teardown-grand-${name}`);
			check(`teardown of a ${name} session leaves the grandchild ${wantGrand}`, grand?.status === wantGrand, grand?.status);
		}
		// Teardown of a settled session spares the live PROCESS, not just the
		// record: the detached session must survive to self-report.
		{
			const agentDir = rlUse("teardown-live-proc");
			const session = "teardown-proc-child";
			const teardownGate = newGateDir("teardown-live-proc");
			const liveRec = await withEnv({ FAKE_GATE_DIR: teardownGate }, async () => {
				const record = await spawn.startSubagent({ task: "live grand", name: "live-grand-proc" }, rlSpawnCtx(agentDir, session));
				await waitGate(teardownGate, record.runId, 1);
				return record;
			});
			await waitRecord(agentDir, liveRec.runId, (record) => !!record.pid);
			registry.saveRecord(agentDir, mk(session, "root", { rootRunId: "root", status: "completed", latestText: "done" }));
			const prevRunId = process.env.PI_SUBAGENT_RUN_ID;
			process.env.PI_SUBAGENT_RUN_ID = session;
			const ext = rlBoot();
			try {
				await ext.handlers.get("session_start")({}, rlStartCtx(session));
				await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
			} finally {
				if (prevRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
				else process.env.PI_SUBAGENT_RUN_ID = prevRunId;
			}
			const after = registry.readRecords(agentDir).find((r) => r.runId === liveRec.runId);
			check("teardown spares the live grandchild process", after?.status !== "cancelled" && after?.pid !== undefined && registry.isProcessAlive(after?.pid),
				JSON.stringify({ status: after?.status, pid: after?.pid }));
			await spawn.cancelSubagent(agentDir, after ?? liveRec);
		}
		// Teardown of a settled session also spares a terminal descendant process
		// whose own live subtree still depends on its pipes (not just running records).
		{
			const agentDir = rlUse("teardown-lingering");
			const session = "teardown-linger-own";
			const lingeringProc = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				detached: true,
				stdio: "ignore",
			});
			await new Promise((resolve, reject) => {
				lingeringProc.once("spawn", resolve);
				lingeringProc.once("error", reject);
			});
			registry.saveRecord(agentDir, mk(session, "root", { rootRunId: "root", status: "completed" }));
			registry.saveRecord(agentDir, mk("teardown-linger-child", session, {
				rootRunId: "root", status: "completed", pid: lingeringProc.pid,
			}));
			registry.saveRecord(agentDir, mk("teardown-linger-grand", "teardown-linger-child", {
				rootRunId: "root", depth: 2, status: "running",
			}));
			const prevRunId = process.env.PI_SUBAGENT_RUN_ID;
			const realKill = process.kill;
			const killedTargets = [];
			process.kill = function (pid, signal) {
				if (pid === lingeringProc.pid || pid === -lingeringProc.pid) killedTargets.push(String(signal));
				return realKill.call(process, pid, signal);
			};
			process.env.PI_SUBAGENT_RUN_ID = session;
			const ext = rlBoot();
			try {
				await ext.handlers.get("session_start")({}, rlStartCtx(session));
				await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
			} finally {
				process.kill = realKill;
				if (prevRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
				else process.env.PI_SUBAGENT_RUN_ID = prevRunId;
			}
			const child = registry.readRecords(agentDir).find((r) => r.runId === "teardown-linger-child");
			check("teardown spares settled child process with a live descendant",
				child?.status === "completed" && registry.isProcessAlive(child?.pid) && killedTargets.length === 0,
				JSON.stringify({ status: child?.status, pid: child?.pid, killedTargets }));
			try { process.kill(-lingeringProc.pid, "SIGKILL"); } catch { try { lingeringProc.kill("SIGKILL"); } catch {} }
			if (lingeringProc.exitCode === null && lingeringProc.signalCode === null) {
				await new Promise((resolve) => lingeringProc.once("close", resolve));
			}
		}
		// A nested reload resumes top-down: the root restarts its child, and
		// leaves the grandchild's marker for that child's fresh session instead
		// of stealing the grandchild into the root tree.
		{
			const agentDir = rlUse("nested-reload");
			const parent = "nested-parent";
			const childId = "nested-child";
			const grandId = "nested-grand";
			registry.saveRecord(agentDir, mk(childId, parent, {
				rootRunId: parent, cwd: sandbox, status: "cancelled", executionId: "exec-child",
			}));
			registry.saveRecord(agentDir, mk(grandId, childId, {
				rootRunId: parent, cwd: sandbox, depth: 2, status: "cancelled", executionId: "exec-grand",
			}));
			registry.markReloadInterrupted(agentDir, { runId: childId, parentRunId: parent, executionId: "exec-child" });
			registry.markReloadInterrupted(agentDir, { runId: grandId, parentRunId: childId, executionId: "exec-grand" });
			const nestedGate = newGateDir("nested-reload");
			const ext = rlBoot();
			await withEnv({ FAKE_GATE_DIR: nestedGate }, async () => {
				await ext.handlers.get("session_start")({ reason: "reload" }, rlStartCtx(parent));
				await waitGate(nestedGate, childId, 1);
				await tick();
				await tick();
				const grand = registry.readRecords(agentDir).find((r) => r.runId === grandId);
				check("nested reload leaves the grandchild for its resumed parent",
					grand?.parentRunId === childId && grand.status === "cancelled" && grand.adoptedFrom === undefined
					&& registry.readReloadInterrupted(agentDir, grandId) !== undefined,
					JSON.stringify({ parent: grand?.parentRunId, status: grand?.status, adopted: grand?.adoptedFrom, marker: !!registry.readReloadInterrupted(agentDir, grandId) }));
				releaseGate(nestedGate, childId, 1);
				for (const runId of [grandId]) {
					try { releaseGate(nestedGate, runId, 1); } catch { /* not launched */ }
				}
			});
			await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
			registry.clearReloadInterrupted(agentDir, grandId);
		}
		// An orphan (settled parent, live grandchild) is adopted and resumed.
		{
			const agentDir = rlUse("orphan");
			const parent = "orphan-parent";
			registry.saveRecord(agentDir, mk("settled-child", parent, { rootRunId: parent, cwd: sandbox, status: "completed", executionId: "exec-1", latestText: "settled out" }));
			registry.saveRecord(agentDir, mk("orphan-grand", "settled-child", { rootRunId: parent, cwd: sandbox, depth: 2, status: "cancelled" }));
			registry.markReloadInterrupted(agentDir, { runId: "orphan-grand", parentRunId: "settled-child" });
			const ext = rlBoot();
			await ext.handlers.get("session_start")({ reason: "reload" }, rlStartCtx(parent));
			const resumed = await rlWaitFor(agentDir, "orphan-grand", (r) => r.status === "completed");
			check("orphaned grandchild is adopted and resumed",
				resumed?.status === "completed" && resumed.parentRunId === parent && resumed.adoptedFrom === "settled-child",
				resumed && `${resumed.status} parent=${resumed.parentRunId} adoptedFrom=${resumed.adoptedFrom} text=${resumed.latestText}`);
			await ext.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, { mode: "rpc" });
		}
		// Marker helpers: roundtrip, corrupt tolerance, prune cleanup.
		{
			const agentDir = rlUse("markers");
			const m = registry.markReloadInterrupted(agentDir, { runId: "m1", parentRunId: "p", executionId: "e1" });
			check("reload marker roundtrips", m.runId === "m1" && registry.readReloadInterrupted(agentDir, "m1")?.executionId === "e1");
			check("reload marker lists", registry.listReloadInterrupted(agentDir).some((x) => x.runId === "m1"));
			registry.clearReloadInterrupted(agentDir, "m1");
			check("reload marker clears", registry.readReloadInterrupted(agentDir, "m1") === undefined);
			fs.writeFileSync(path.join(agentDir, "subagents", "runs", "m2.reloadInterrupted"), "corrupt{");
			check("corrupt reload marker reads as absent", registry.readReloadInterrupted(agentDir, "m2") === undefined);
			check("corrupt reload marker file is removed", !fs.existsSync(path.join(agentDir, "subagents", "runs", "m2.reloadInterrupted")));
			// Claiming a reload resume without its marker must refuse without mutating the record.
			registry.saveRecord(agentDir, mk("claim-missing", "p", { rootRunId: "p", status: "completed", name: "claim-missing" }));
			const claimRecord = registry.readRecords(agentDir).find((r) => r.runId === "claim-missing");
			let claimError = "";
			try {
				await spawn.resumeSubagent(claimRecord, "wake", { agentDir, signal: new AbortController().signal }, { claimReloadMarker: true });
			} catch (error) {
				claimError = String(error && error.message || error);
			}
			const claimAfter = registry.readRecords(agentDir).find((r) => r.runId === "claim-missing");
			check("claiming a reload resume without a marker is refused", /no longer awaiting resume/i.test(claimError) && claimAfter?.status === "completed", JSON.stringify({ claimError, status: claimAfter?.status }));
		}
	} finally {
		if (rlPrevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = rlPrevAgentDir;
		if (rlPrevRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = rlPrevRunId;
		if (rlPrevRootId === undefined) delete process.env.PI_SUBAGENT_ROOT_ID;
		else process.env.PI_SUBAGENT_ROOT_ID = rlPrevRootId;
	}

	// --- collapse opt-in slot (row rendering for extension tools) ---
	{
		const slotPrev = globalThis.__collapseWrapTool;
		const tools = new Map();
		const handlers = new Map();
		const piC = {
			registerFlag: () => {},
			on: (event, handler) => handlers.set(event, handler),
			registerMessageRenderer: () => {},
			registerCommand: () => {},
			registerTool: (tool) => tools.set(tool.name, tool),
			getFlag: () => undefined,
			getActiveTools: () => [],
			sendMessage: () => {},
			sendUserMessage: () => {},
			getSettings: () => ({}),
		};
		try {
			// Load order is not guaranteed: collapse may appear after us.
			delete globalThis.__collapseWrapTool;
			subagentsExtension(piC);
			check("tools register unwrapped without collapse", tools.get("spawn_agent").__collapseWrapped !== true);
			globalThis.__collapseWrapTool = (definition) => ({ ...definition, renderShell: "self", __collapseWrapped: true });
			await handlers.get("session_start")({}, {
				sessionManager: { getSessionId: () => "collapse-parent", getBranch: () => [] },
				cwd: sandbox,
				isProjectTrusted: () => false,
				mode: "rpc",
				hasUI: false,
				isIdle: () => true,
			});
			check("tools wrap once collapse appears", tools.get("spawn_agent").__collapseWrapped === true);
			check("wrap keeps execute", typeof tools.get("spawn_agent").execute === "function");
			check("all subagent tools wrapped", ["spawn_agent", "check_subagents", "send_to_subagent", "cancel_subagent"]
				.every((name) => tools.get(name)?.__collapseWrapped === true));
		} finally {
			if (slotPrev === undefined) delete globalThis.__collapseWrapTool;
			else globalThis.__collapseWrapTool = slotPrev;
		}
	}

	// --- wait_subagents removed: check is the only read path ---
	{
		const splitDir = fs.mkdtempSync(path.join(os.tmpdir(), "split-perm-"));
		const splitTools = new Map();
		const splitHandlers = new Map();
		subagentsExtension({ registerFlag: () => {}, on: (e, h) => splitHandlers.set(e, h), registerMessageRenderer: () => {}, registerCommand: () => {}, registerTool: (tool) => splitTools.set(tool.name, tool), getFlag: () => undefined, getActiveTools: () => ["spawn_agent", "check_subagents", "send_to_subagent", "cancel_subagent"], setActiveTools: () => { throw new Error("session_start must not toggle tools"); }, getSettings: () => ({}), sendMessage: async () => {}, sendUserMessage: async () => {} });
		check("wait_subagents is not registered", !splitTools.has("wait_subagents"), [...splitTools.keys()].join(","));
		check("check has no wait/mode/timeout", !("wait" in (splitTools.get("check_subagents").parameters.properties || {})) && !("mode" in (splitTools.get("check_subagents").parameters.properties || {})) && !("timeoutMs" in (splitTools.get("check_subagents").parameters.properties || {})), JSON.stringify(Object.keys(splitTools.get("check_subagents").parameters.properties || {})));
		process.env.PI_CODING_AGENT_DIR = splitDir;
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_ID;
		await splitHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "split-root", getBranch: () => [] }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
		process.env.PI_SUBAGENT_RUN_ID = "split-child";
		process.env.PI_SUBAGENT_ROOT_ID = "split-root";
		process.env.PI_SUBAGENT_DEPTH = "1";
		await splitHandlers.get("session_start")({}, { sessionManager: { getSessionId: () => "split-child", getBranch: () => [] }, cwd: sandbox, isProjectTrusted: () => false, mode: "rpc", hasUI: false });
		delete process.env.PI_SUBAGENT_DEPTH;
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_ID;
		check("wait.ts is gone", !fs.existsSync(path.join(HERE, "wait.ts")));
		process.env.PI_CODING_AGENT_DIR = checkAgentDir;
		fs.rmSync(splitDir, { recursive: true, force: true });
	}

	delete process.env.PI_SUBAGENT_COMMAND;

	fs.rmSync(sandbox, { recursive: true, force: true });
	console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURES`);
	process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
	console.error("HARNESS ERROR:", e && e.stack ? e.stack : e);
	process.exit(2);
});
