// Fake Pi child for integration tests. Supports the small RPC subset used by
// spawn-agent.ts and makes no API calls.
//
// Runs are serialized like real pi: a prompt that arrives while a turn is
// active (steer/follow-up) is queued and processed after the current turn
// settles. Without this, overlapping fake turns settle out of order and make
// timing-sensitive assertions nondeterministic.
const fs = require("node:fs");
const path = require("node:path");
const text = process.env.FAKE_TEXT ?? "fake done";
const exitCode = Number(process.env.FAKE_EXIT ?? 0);
const sessionId = process.env.FAKE_SESSION_ID ?? process.env.PI_SUBAGENT_RUN_ID ?? "fake-session";
const mode = process.env.FAKE_MODE ?? "";
const gateDir = process.env.FAKE_GATE_DIR ?? "";
const stateGate = process.env.FAKE_STATE_GATE ?? "";

if (process.env.FAKE_STDERR) process.stderr.write(`${process.env.FAKE_STDERR}\n`);

if (gateDir && process.env.PI_SUBAGENT_RUN_ID) {
	fs.mkdirSync(gateDir, { recursive: true });
	fs.writeFileSync(path.join(gateDir, `${process.env.PI_SUBAGENT_RUN_ID}.commands.jsonl`), "");
}

if (process.env.FAKE_ARGS_DIR && process.env.PI_SUBAGENT_RUN_ID) {
	fs.mkdirSync(process.env.FAKE_ARGS_DIR, { recursive: true });
	fs.writeFileSync(
		path.join(process.env.FAKE_ARGS_DIR, `${process.env.PI_SUBAGENT_RUN_ID}.json`),
		JSON.stringify(process.argv.slice(2)),
	);
	fs.writeFileSync(
		path.join(process.env.FAKE_ARGS_DIR, `${process.env.PI_SUBAGENT_RUN_ID}.env.json`),
		JSON.stringify({
			PI_SUBAGENT_MAX_DEPTH: process.env.PI_SUBAGENT_MAX_DEPTH,
			PI_SUBAGENT_DEPTH_FLAG_OVERRIDE: process.env.PI_SUBAGENT_DEPTH_FLAG_OVERRIDE,
		}),
	);
}

let line = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
// Test mode coalesced-settle: buffer a command's entire response (response +
// settlement lines) into ONE stdout write. Pipes deliver small single writes
// atomically, so the parent processes response+settlement in one synchronous
// chunk — the shape that exposes startup-flush races deterministically.

let runCount = 0;
let runActive = false;
/** Cancels a held turn's wake-up wait; null when the turn is not held. */
let pendingFinish = null;
const queue = [];

/** Queue a prompt when a turn is active; start it immediately otherwise. */
function run(message, kind = "prompt") {
	if (runActive) {
		queue.push({ message, kind });
		return;
	}
	startRun(message, kind);
}

function drainQueue() {
	if (runActive) return;
	const next = queue.shift();
	if (next) startRun(next.message, next.kind);
}

function startRun(message, kind) {
	const currentRun = ++runCount;
	runActive = true;
	line({ type: "agent_start" });
	const finish = () => {
		// Real pi abort behavior for first-turn tests: abort ends the whole run;
		// queued prompts do not continue in that run.
		if (mode === "abort-first" && currentRun === 1) {
			runActive = false;
			pendingFinish = null;
			line({ type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					api: "fake",
					provider: "fake",
					model: "fake-model",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "aborted",
					timestamp: Date.now(),
				} });
			line({ type: "agent_end", messages: [] });
			line({ type: "agent_settled" });
			return;
		}
		if (mode === "oversized-line") {
			process.stdout.write("x".repeat(Number(process.env.FAKE_LINE_LENGTH ?? 4096)));
			return;
		}
		const output = String(message).startsWith("ui:") ? message : kind === "steer" || currentRun > 1 ? `steered: ${message}` : text;
		const messageEnd = {
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: output }],
				api: "fake",
				provider: "fake",
				model: "fake-model",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
				stopReason: exitCode === 0 ? "stop" : "error",
				...(exitCode === 0 ? {} : { errorMessage: "fake failure" }),
				timestamp: Date.now(),
			},
		};
		const imageResult = {
			role: "toolResult", toolCallId: "image-1", toolName: "read",
			content: [{ type: "image", mimeType: "image/png", data: mode.startsWith("large-") ? "AAAA".repeat(512 * 1024) : "" }],
			isError: false, timestamp: Date.now(),
		};
		if (mode === "large-image") {
			line({ type: "tool_execution_end", toolCallId: "image-1", toolName: "read", result: imageResult, isError: false });
		}
		const settle = () => {
			runActive = false;
			pendingFinish = null;
			line({ type: "agent_end", messages: mode === "large-aggregate" ? [imageResult, imageResult, messageEnd.message] : [] });
			// Like real pi: agent_end closes one turn, agent_settled only when no
			// queued continuation remains. Queued steer/follow-up prompts drain first.
			if (queue.length > 0) { drainQueue(); return; }
			line({ type: "agent_settled" });
		};
		if (mode === "split-utf8") {
			const encoded = Buffer.from(`${JSON.stringify(messageEnd)}\n`);
			const marker = Buffer.from("😀");
			const index = encoded.indexOf(marker);
			if (index >= 0) {
				process.stdout.write(encoded.subarray(0, index + 2));
				setTimeout(() => {
					process.stdout.write(encoded.subarray(index + 2));
					settle();
				}, 10);
				return;
			}
		}
		line(messageEnd);
		settle();
	};
	if (!gateDir) {
		finish();
		return;
	}
	// Deterministic turn gate: signal that this turn is live, then hold its
	// finish until the test writes <runId>.<turn>.go. No wall-clock delay.
	const runId = process.env.PI_SUBAGENT_RUN_ID ?? sessionId;
	const gateBase = path.join(gateDir, `${runId}.${currentRun}`);
	fs.mkdirSync(gateDir, { recursive: true });
	fs.writeFileSync(`${gateBase}.ready`, String(process.pid));
	let timer;
	const cancel = () => {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	const poll = () => {
		timer = undefined;
		if (pendingFinish !== cancel) return;
		if (fs.existsSync(`${gateBase}.go`)) {
			pendingFinish = null;
			finish();
			return;
		}
		timer = setTimeout(poll, 5);
	};
	pendingFinish = cancel;
	poll();
}

// Like real pi, abort ends the whole run: the pending finish (if any) is
// dropped, the turn settles with stopReason aborted, and agent_settled fires.
// Real pi does not continue queued work after abort (the aborted signal kills
// the next model call too), so the queue is cleared here as well.
function abortTurn() {
	if (!runActive) return;
	runActive = false;
	queue.length = 0;
	if (pendingFinish) {
		pendingFinish();
		pendingFinish = null;
	}
	line({ type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: "fake",
			provider: "fake",
			model: "fake-model",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "aborted",
			timestamp: Date.now(),
		} });
	line({ type: "agent_end", messages: [] });
	line({ type: "agent_settled" });
}

let pendingUi = false;
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk.toString();
	while (true) {
		const newline = buffer.indexOf("\n");
		if (newline < 0) break;
		const raw = buffer.slice(0, newline).replace(/\r$/, "");
		buffer = buffer.slice(newline + 1);
		if (!raw.trim()) continue;
		let command;
		try { command = JSON.parse(raw); } catch { continue; }
		if (gateDir) {
			try {
				const runId = process.env.PI_SUBAGENT_RUN_ID ?? sessionId;
				fs.appendFileSync(path.join(gateDir, `${runId}.commands.jsonl`), `${JSON.stringify({
					type: command.type, message: command.message, streamingBehavior: command.streamingBehavior, active: runActive, runCount,
				})}\n`);
			} catch { /* trace is best effort */ }
		}
		if (command.type === "get_state") {
			if (mode === "ignore-state") continue;
			const respondState = () => line({ type: "response", id: command.id, command: "get_state", success: true, data: {
				sessionId, thinkingLevel: "off", isStreaming: false, isCompacting: false,
				steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
				autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
			} });
			if (stateGate) {
				// Deterministic slow boot: signal the request, then wait for <runId>.go.
				const runId = process.env.PI_SUBAGENT_RUN_ID ?? sessionId;
				const gateBase = path.join(stateGate, runId);
				fs.mkdirSync(stateGate, { recursive: true });
				fs.writeFileSync(`${gateBase}.ready`, String(process.pid));
				const pollState = () => {
					if (!fs.existsSync(`${gateBase}.go`)) {
						setTimeout(pollState, 5);
						return;
					}
					respondState();
				};
				pollState();
			} else respondState();
			if (mode === "close-stdin") {
				fs.closeSync(0);
				process.stdin.destroy();
				setInterval(() => {}, 1000);
			}
		} else if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
			if (command.message === "hang") continue;
			if (command.message === "reject") {
				line({ type: "response", id: command.id, command: command.type, success: false, error: "fake rejection" });
				continue;
			}
			const respondAndRun = () => {
				line({ type: "response", id: command.id, command: command.type, success: true });
				if (mode === "exit-on-prompt") {
					process.exit(2);
				}
				if (mode === "kill-on-prompt") {
					process.kill(process.pid, "SIGKILL");
					return;
				}
				if (command.message === "ui-request") {
				pendingUi = true;
				line({ type: "extension_ui_request", id: "ui-1", method: "select", title: "Choose", options: ["approved", "denied"] });
				} else {
					run(command.message, command.streamingBehavior ? "steer" : command.type);
				}
			};
			if (mode === "coalesced-settle" && !gateDir) {
				const out = [];
				const realLine = line;
				line = (obj) => { out.push(`${JSON.stringify(obj)}\n`); };
				try { respondAndRun(); } finally { line = realLine; }
				process.stdout.write(out.join(""));
			} else respondAndRun();
		} else if (command.type === "abort" || command.type === "clear_queue") {
			line({ type: "response", id: command.id, command: command.type, success: true,
				...(command.type === "clear_queue" ? { data: { steering: [], followUp: [] } } : {}) });
			if (command.type === "abort") abortTurn();
		} else if (command.type === "extension_ui_response") {
			if (pendingUi) {
				pendingUi = false;
				run(`ui: ${command.value ?? "cancelled"}`);
			}
		} else {
			line({ type: "response", id: command.id, command: command.type, success: false, error: "unsupported fake RPC command" });
		}
	}
});
