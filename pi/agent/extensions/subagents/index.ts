import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
	getAgentDir,
	getMarkdownTheme,
	type ExtensionAPI,
	type SessionEntry,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { Type, type TSchema } from "typebox";
import { currentDepth, loadSettings, THINKING_LEVEL_VALUES } from "./config.ts";
import { computeFlush, restoreCostFloor, type AttributedUsage, type CostFloor } from "./cost.ts";
import {
	appendAgentMessage,
	clearInterrupting,
	clearMeshOffline,
	clearRecordPid,
	clearReloadInterrupted,
	descendantsOf,
	executionResultKey,
	forwardTargetForFailed,
	getCachedRecords,
	hideUncollectedRow,
	isProcessAlive,
	isTerminalStatus,
	isWaitingForChildren,
	listFooterDismissed,
	listReloadInterrupted,
	markFooterDismissed,
	markInterrupting,
	markMeshOffline,
	markRecordResultState,
	markReloadInterrupted,
	pruneRecords,
	readMeshOffline,
	readRecords,
	readReloadInterrupted,
	resolveAgentPath,
	saveRecord,
	type ReloadInterruptMarker,
	type UncollectedHideGate,
	uniqueSiblingName,
	withRecordLock,
} from "./registry.ts";
import { startMeshServer, meshSocketDir, meshSocketPath, sanitizeRunId, sendMeshMessage, sweepStaleSockets, type MeshEnvelope, type MeshServer } from "./mesh.ts";
import { SubagentStatusWidget } from "./widget.ts";
import {
	cancelSubagent,
	gate,
	killPidTree,
	reapOwnedIfDrained,
	resumeSubagent,
	startSubagent,
	terminateOwnedSubagents,
} from "./spawn-agent.ts";
import { deliverMessage } from "./delivery.ts";
import { finalizeOwnRun, maybeWakeParent, summarizeSettleEvent, type SettleEventLike } from "./self-report.ts";
import { normalizeMessageMode, type AgentRecord, type SubagentMessageMode, type SubagentSettings, type UsageSummary } from "./types.ts";

interface RuntimeState {
	runId: string;
	rootRunId: string;
	depth: number;
	settings: SubagentSettings;
	projectTrusted: boolean;
}

interface MeshUi {
	notify?: (message: string, type?: "error" | "warning" | "info") => void;
}

type DirectMeshMode = Exclude<SubagentMessageMode, "interrupt">;

const SpawnAgentSchema = Type.Object({
	task: Type.String({ description: "Task to delegate" }),
	name: Type.String({ description: "Subagent name (required, unique among siblings)" }),
	cwd: Type.Optional(Type.String({ description: "Working directory (relative unless absolute)" })),
	model: Type.Optional(Type.String({ description: "Exact model selector. It overrides configured and inherited defaults." })),
	thinking: Type.Optional(
		Type.String({ description: "Thinking level for this subagent", enum: [...THINKING_LEVEL_VALUES] }),
	),
	tools: Type.Optional(Type.Array(Type.String(), { description: "A subset of your active tools. Omit to inherit all of them." })),
	maxDepth: Type.Optional(Type.Integer({
		description: "Tree depth budget for this spawn. Omit to inherit (default 2). Only the root session sets it; descendants inherit and cannot raise it. 0 disables spawning entirely, so a spawn with maxDepth 0 always fails; use at least 1.",
		minimum: 0,
	})),
});

const CheckSchema = Type.Object({
	targets: Type.Optional(Type.Array(Type.String(), {
		description: "Tree path, name, run id, or session id. Omit for all of them. A path can be /a/b, me/child, or ../sibling.",
	})),
});

const CancelSchema = Type.Object({
	target: Type.String({ description: "Tree path, name, run id, or session id. Paths with /a/b start at the root. me/child names your child. ../name names a sibling. Two dots reach the root from a direct child. A single slash reaches the root from below." }),
});

const SendSchema = Type.Object({
	target: Type.String({ description: "Tree path, name, run id, or session id. A path can be /a/b, me/child, or ../sibling." }),
	message: Type.String({ description: "Message for the subagent" }),
	mode: Type.Optional(Type.String({
		description: "Message mode. steer applies after the current tool call. followUp waits for the agent to settle. interrupt stops a descendant's current tool call and applies on arrival. Default steer. Interrupt runs down the supervision line only. The receipt states the delivery.",
		enum: ["steer", "followUp", "interrupt"],
	})),
});

const RESULT_OUTPUT_CAP = 8000;

/** Message that restarts an interrupted turn from its transcript after a reload. */
const RELOAD_RESUME_MESSAGE =
	"The parent session reloaded and your previous turn was interrupted before it could finish. " +
	"Continue your task from where you left off; do not restart work already present in the transcript above.";

function cap(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function shortId(runId: string): string {
	return runId.slice(0, 8);
}

export default function subagentsExtension(pi: ExtensionAPI) {
	// The collapse extension offers this slot so other extensions can opt their
	// tools into compact rows. It needs the full definition, which the public
	// tool listing does not expose. Without collapse, tools register unchanged.
	// Extension load order is not guaranteed, so a definition registered before
	// collapse appeared is retried at session_start, when every extension is up.
	type RegisteredTool = ToolDefinition<TSchema, unknown>;
	const pendingCollapse: RegisteredTool[] = [];
	const registerTool = <TParams extends TSchema, TDetails = unknown>(definition: ToolDefinition<TParams, TDetails>): void => {
		const wrap = (globalThis as Record<string, any>).__collapseWrapTool;
		if (typeof wrap === "function") {
			pi.registerTool(wrap(definition));
			return;
		}
		pi.registerTool(definition);
		pendingCollapse.push(definition as unknown as RegisteredTool);
	};
	const drainPendingCollapse = () => {
		if (pendingCollapse.length === 0) return;
		const wrap = (globalThis as Record<string, any>).__collapseWrapTool;
		if (typeof wrap !== "function") return;
		while (pendingCollapse.length > 0) pi.registerTool(wrap(pendingCollapse.pop()));
	};
	let runtime: RuntimeState | undefined;
	/** A failed subagent session cannot receive work; its own record is the
	 * authority on that even while a lingering process still holds child pipes. */
	const ownRecordFailed = (): boolean => {
		if (!runtime) return false;
		try {
			return getCachedRecords(getAgentDir()).find((record) => record.runId === runtime!.runId)?.status === "failed";
		} catch {
			return false;
		}
	};

	let widget: SubagentStatusWidget | undefined;
	let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
	let deliveryRetryDelay = 1000;
	let keepAlive: ReturnType<typeof setInterval> | undefined;
	let sessionAbort = new AbortController();
	let shuttingDown = false;
	let agentActive = false;
	let isIdle: (() => boolean) | undefined;
	let delivering = false;
	let deliveryPaused = false;
	let activeSignal: AbortSignal | undefined;
	/** Abort this session's own turn. Armed per turn; mesh interrupts call it. */
	let abortOwn: (() => void) | undefined;
	/** Inbound mesh texts held while this run is aborting for an interrupt.
	 * Real pi drops queued steer/follow-up text when the abort lands, so every
	 * arrival waits for the aborted settle and then injects in arrival order.
	 * Interrupts themselves are stored as steer (the fresh turn). */
	const pendingMeshAfterAbort: Array<{ from: string; mode: DirectMeshMode; text: string }> = [];
	let ownInterruptPending = false;
	/** Subagent sessions hold inbound mesh text until their first agent_start:
	 * injecting during session_start would start a turn before the parent's
	 * initial task prompt and make that prompt fail as "already processing". */
	let hasRunStarted = false;
	const pendingStartMesh: Array<{ from: string; mode: SubagentMessageMode; text: string }> = [];
	let meshServer: MeshServer | undefined;
	let meshWarned = false;
	interface MeshBindResult { error?: unknown; aborted?: boolean }
	// One bind in flight per runtime: concurrent startup/tool executes must
	// share it, otherwise a second startMeshServer unlinks the first socket.
	let meshBindInFlight: { runtime: RuntimeState; promise: Promise<MeshBindResult> } | undefined;
	// Bind with retries: a resumed session can race its own dying predecessor
	// for the socket name, and a reload may never re-fire session_start at all.
	// Without this socket no tree message can reach this session, so every
	// tool execute ensures it (lazy path, extension scope so tools can call it).
	const bindMeshServer = (agentDir: string): Promise<MeshBindResult> => {
		if (!runtime || shuttingDown || meshServer) return Promise.resolve({});
		const targetRuntime = runtime;
		if (meshBindInFlight?.runtime === targetRuntime) return meshBindInFlight.promise;
		const socketDir = meshSocketDir(agentDir);
		const runId = targetRuntime.runId;
		const rootRunId = targetRuntime.rootRunId;
		const maxLineChars = targetRuntime.settings.rpcMaxLineChars;
		const bind = async (): Promise<MeshBindResult> => {
			let lastError: unknown;
			for (let attempt = 0; attempt < 3; attempt++) {
				if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
				if (shuttingDown || runtime !== targetRuntime) return { aborted: true };
				try {
					const server = await startMeshServer({
						socketDir,
						runId,
						maxLineChars,
						isKnownRunId: (id) =>
							id === rootRunId ||
							getCachedRecords(agentDir).some((record) => record.runId === id && record.rootRunId === rootRunId),
						onMessage: handleMeshMessage,
					});
					// Shutdown or another session_start raced the bind: close the
					// loser instead of leaving an orphaned listener/socket behind.
					if (shuttingDown || runtime !== targetRuntime) {
						try { await server.close(); } catch { /* already gone */ }
						return { aborted: true };
					}
					meshServer = server;
					return {};
				} catch (error) {
					lastError = error;
				}
			}
			if (shuttingDown || runtime !== targetRuntime) return { aborted: true };
			return { error: lastError };
		};
		const entry: { runtime: RuntimeState; promise: Promise<MeshBindResult> } = {
			runtime: targetRuntime,
			promise: Promise.resolve({}),
		};
		entry.promise = bind().finally(() => {
			if (meshBindInFlight === entry) meshBindInFlight = undefined;
		});
		meshBindInFlight = entry;
		return entry.promise;
	};
	// Consecutive failed mesh binds + executes to skip before retrying.
	// Count-based (freeze-immune): under sustained load each tool execute
	// gets a later chance instead of hammering rapid failing binds.
	let meshBindFailures = 0;
	let meshBindCooldown = 0;
	const MESH_BIND_MAX_SKIP = 15;
	const recordMeshBindFailure = (lastError: unknown) => {
		if (!runtime) return;
		meshBindFailures++;
		meshBindCooldown = Math.min(2 ** Math.min(meshBindFailures, 5) - 1, MESH_BIND_MAX_SKIP);
		try {
			markMeshOffline(getAgentDir(), runtime.runId, lastError instanceof Error ? lastError.message : String(lastError), meshBindFailures);
		} catch { /* the marker is best effort */ }
	};
	const recordMeshBindSuccess = () => {
		if (!runtime) return;
		meshBindFailures = 0;
		meshBindCooldown = 0;
		try {
			clearMeshOffline(getAgentDir(), runtime.runId);
		} catch { /* the marker is best effort */ }
	};
	const noteMeshBindOutcome = (lastError: unknown, ui?: MeshUi) => {
		if (meshServer) {
			recordMeshBindSuccess();
			return;
		}
		recordMeshBindFailure(lastError);
		if (meshWarned) return;
		meshWarned = true;
		try {
			ui?.notify?.(`Subagent mesh offline (${lastError instanceof Error ? lastError.message : String(lastError)}): this session cannot receive tree messages.`, "error");
		} catch { /* notification is best effort */ }
	};
	const ensureMeshBound = async (ui?: MeshUi) => {
		if (!runtime || shuttingDown) return;
		const agentDir = getAgentDir();
		// A stale handle (server object set, socket file gone - killed racing
		// predecessor, external unlink) must rebind, not early-return deaf.
		const stale = meshServer;
		if (stale) {
			try {
				if (!existsSync(meshSocketPath(meshSocketDir(agentDir), runtime.runId))) {
					try { await stale.close(); } catch { /* already gone */ }
					if (meshServer === stale) meshServer = undefined;
				}
			} catch { /* on doubt keep the existing handle */ }
		}
		if (meshServer) return;
		if (meshBindCooldown > 0) {
			meshBindCooldown--;
			return;
		}
		const outcome = await bindMeshServer(agentDir);
		if (!outcome.aborted) noteMeshBindOutcome(outcome.error, ui);
	};
	const deliveredResults = new Set<string>();
	const notifiedResults = new Set<string>();
	const seenDescendantResults = new Set<string>();
	/** Per-child reported subtree-cost totals. Rebuilt from session entries on start/tree; advanced by flushes. */
	const costFloor: CostFloor = new Map();
	const resultKey = (record: AgentRecord) => executionResultKey(record);
	/** Terminal records whose report this session has not consumed yet. */
	const undelivered = (records: readonly AgentRecord[]) =>
		records.filter((record) => isTerminalStatus(record.status) && !record.resultsDelivered && !deliveredResults.has(resultKey(record)));
	/** Terminal records this session has not pinged yet (steering notice, not body). */
	const unpinged = (records: readonly AgentRecord[]) =>
		records.filter((record) => isTerminalStatus(record.status) && !record.resultsDelivered && !deliveredResults.has(resultKey(record)) && !notifiedResults.has(resultKey(record)));
	/** Finished report body, or the live activity line while the child runs. */
	const resultBody = (record: AgentRecord): string =>
		isTerminalStatus(record.status)
			? cap(record.status === "completed" ? record.latestText || "(no output)" : record.error || record.status, RESULT_OUTPUT_CAP)
			: `still running: ${record.currentTool || record.activity || record.status}`;
	const formatResult = (record: AgentRecord, meta?: string): string =>
		`### ${record.name} — ${record.status}${meta ? `\n${meta}` : ""}\n\n${resultBody(record)}`;
	/** Re-read a record so send/cancel decisions use the latest on-disk state. */
	const senderName = (runId: string): string => {
		if (runId === runtime?.rootRunId) return "root";
		return getCachedRecords(getAgentDir()).find((record) => record.runId === runId)?.name ?? runId;
	};
	/** Inject mesh text into this session with its own mode. triggerTurn lets
	 * an idle session start a turn; while busy the host queues the message and
	 * applies it at the current boundary (steer after the tool call, follow-up
	 * at settle), so nothing waits for our own flush. */
	const injectMeshNow = async (from: string, mode: DirectMeshMode, text: string) => {
		try {
			await pi.sendMessage(
				{ customType: "subagent-message", content: `[${senderName(from)}] ${text}`, display: false },
				{ triggerTurn: true, deliverAs: mode },
			);
		} catch {
			// Session ending or host rejection: the message is dropped.
		}
	};
	const injectMeshText = async (from: string, mode: SubagentMessageMode, text: string) => {
		if (!runtime || shuttingDown || ownRecordFailed()) return;
		// Audit first: the append-only log never touches the record JSON
		// (owned by the parent process), so logging cannot regress it.
		try {
			await appendAgentMessage(getAgentDir(), runtime.runId, { from, mode, text });
		} catch {
			// Audit never blocks delivery.
		}
		if (!hasRunStarted && runtime.depth > 0) {
			pendingStartMesh.push({ from, mode, text });
			return;
		}
		if (mode === "interrupt") {
			// Ancestor interrupt on a busy target: mark the run, abort its
			// current turn, and hold the text. An aborted run settles without
			// agent_before_settle and cannot continue from a queued steer, so
			// the interrupt text starts a fresh turn from agent_settled. On an
			// idle target it is a normal steer with triggerTurn.
			const idle = !isIdle || isIdle();
			if (idle || typeof abortOwn !== "function") {
				await injectMeshNow(from, "steer", text);
				return;
			}
			if (ownInterruptPending) {
				pendingMeshAfterAbort.push({ from, mode: "steer", text });
				return;
			}
			try {
				markInterrupting(getAgentDir(), runtime.runId);
			} catch {
				// Without the marker the parent would treat the abort as a
				// cancellation; steer instead of killing the run.
				await injectMeshNow(from, "steer", text);
				return;
			}
			pendingMeshAfterAbort.push({ from, mode: "steer", text });
			ownInterruptPending = true;
			try {
				abortOwn();
			} catch {
				pendingMeshAfterAbort.pop();
				ownInterruptPending = false;
				try { clearInterrupting(getAgentDir(), runtime.runId); } catch { /* best effort */ }
				await injectMeshNow(from, "steer", text);
			}
			return;
		}
		if (ownInterruptPending) {
			pendingMeshAfterAbort.push({ from, mode, text });
			return;
		}
		await injectMeshNow(from, mode, text);
	};
	const deliverPendingAfterAbort = async () => {
		if (pendingMeshAfterAbort.length === 0) return;
		const pending = pendingMeshAfterAbort.splice(0);
		ownInterruptPending = false;
		for (const item of pending) {
			if (shuttingDown) break;
			await injectMeshNow(item.from, item.mode, item.text);
		}
	};
	// Recently seen inbound mesh envelope ids. The sender retries after any
	// transport failure, so the same envelope can arrive twice (both copies
	// are ACKed); the second copy must not audit, park, or inject again.
	// Bounded: insertion-ordered, the oldest id goes past the cap.
	const seenMeshIds = new Set<string>();
	const SEEN_MESH_ID_CAP = 200;
	const handleMeshMessage = (envelope: MeshEnvelope) => {
		if (!runtime || shuttingDown) return;
		if (seenMeshIds.has(envelope.id)) return;
		seenMeshIds.add(envelope.id);
		if (seenMeshIds.size > SEEN_MESH_ID_CAP) {
			const oldest = seenMeshIds.values().next().value;
			if (oldest !== undefined) seenMeshIds.delete(oldest);
		}
		if (ownRecordFailed()) {
			// A failed session cannot receive: forward messages and completion
			// notices to its parent chain through the same delivery path as
			// send_to_subagent (resume context is unavailable here, so a dead
			// ancestor stays offline).
			const agentDir = getAgentDir();
			const own = getCachedRecords(agentDir).find((record) => record.runId === runtime!.runId);
			if (!own) return;
			let forwarded: string;
			if (envelope.type === "settled") {
				const status = (envelope.payload as { status?: unknown }).status;
				forwarded = `Subagent ${envelope.from} finished (${typeof status === "string" ? status : "terminal"}). Its parent ${own.name} failed; notification forwarded. Use check_subagents.`;
			} else {
				const text = (envelope.payload as { text?: unknown }).text;
				if (typeof text !== "string" || !text) return;
				forwarded = `Message for failed subagent ${own.name} (forwarded): ${text}`;
			}
			void deliverMessage({
				agentDir,
				fromRunId: envelope.from,
				target: own,
				rootRunId: own.rootRunId,
				text: forwarded,
				mode: envelope.type === "settled" || envelope.type === "interrupt" ? "steer" : envelope.type,
				forbidSelf: true,
			}).catch(() => {});
			return;
		}
		if (envelope.type === "settled") {
			scheduleDelivery(0);
			return;
		}
		const text = (envelope.payload as { text?: unknown }).text;
		if (typeof text !== "string" || !text) return;
		void injectMeshText(envelope.from, envelope.type, text);
	};
	const formatPing = (record: AgentRecord): string =>
		`Subagent ${record.name} finished (${record.status}, run ${shortId(record.runId)}). Use check_subagents to read its result.`;
	const rememberNotified = (records: AgentRecord[]) => {
		for (const record of records) {
			notifiedResults.add(resultKey(record));
		}
	};
	const rememberDelivered = (records: AgentRecord[]) => {
		for (const record of records) {
			deliveredResults.add(resultKey(record));
			notifiedResults.add(resultKey(record));
			try { markRecordResultState(getAgentDir(), record, "resultsDelivered"); } catch {
				// Keep the report in the returned content even if disk persistence fails.
				// Session receipts restore this in-memory claim after reload.
			}
		}
	};
	const restoreReceipts = (entries: readonly SessionEntry[], viewerRunId?: string) => {
		seenDescendantResults.clear();
		for (const entry of entries) {
			const rawDetails = entry.type === "custom_message" && entry.customType === "subagent-results"
				? entry.details : entry.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
			const details = rawDetails as { resultKeys?: unknown; notifiedKeys?: unknown; seenDescendantResults?: unknown } | undefined;
			for (const key of Array.isArray(details?.resultKeys) ? details.resultKeys : []) {
				if (typeof key === "string") { deliveredResults.add(key); notifiedResults.add(key); }
			}
			for (const key of Array.isArray(details?.notifiedKeys) ? details.notifiedKeys : []) {
				if (typeof key === "string") notifiedResults.add(key);
			}
			for (const key of Array.isArray(details?.seenDescendantResults) ? details.seenDescendantResults : []) {
				if (typeof key === "string") seenDescendantResults.add(key);
			}
		}
		// Second durability leg for observation: transcript receipts are lost to
		// compaction, forks, and branch subsets, but the dismissal sidecars
		// survive. Claims need no help here; their markers already persist.
		// The viewer is explicit because fresh startups restore before the
		// runtime exists - without it every dismissed descendant resurfaces
		// after quit+resume.
		const viewer = viewerRunId ?? runtime?.runId;
		if (viewer) {
			try {
				for (const key of listFooterDismissed(getAgentDir(), viewer)) seenDescendantResults.add(key);
			} catch {
				// Observation is best effort; the transcript leg still applies.
			}
		}
	};

	/** Hold the event loop open while background children run (matters for print-mode parents). */
	const refreshKeepAlive = () => {
		if (!runtime || shuttingDown) return;
		let pending: boolean;
		try {
			pending = descendantsOf(getCachedRecords(getAgentDir()), runtime!.runId).some(
				(record) => !isTerminalStatus(record.status),
			);
		} catch {
			return;
		}
		if (pending) ensureKeepAlive();
		else clearKeepAlive();
	};
	const ensureKeepAlive = () => {
		if (!runtime || shuttingDown || keepAlive) return;
		keepAlive = setInterval(() => {}, 60000);
	};
	const clearKeepAlive = () => {
		if (!keepAlive) return;
		clearInterval(keepAlive);
		keepAlive = undefined;
	};

	/** Deliver finished-but-undelivered child results to this session, debounced so parallel finishes batch into one message. */
	const scheduleDelivery = (delay = 1000) => {
		if (deliveryTimer || shuttingDown) return;
		deliveryTimer = setTimeout(async () => {
			deliveryTimer = undefined;
			try {
				await deliverResults();
				deliveryRetryDelay = 1000;
			} catch {
				// Keep the result unclaimed and back off while this session is alive.
				const retryDelay = deliveryRetryDelay;
				deliveryRetryDelay = Math.min(deliveryRetryDelay * 2, 30000);
				scheduleDelivery(retryDelay);
			}
		}, delay);
		// Unlike progress/debounce timers, this timer is the only thing that can
		// deliver a completed result after a print-mode parent becomes idle. Keep it
		// referenced so the parent cannot exit before the automatic delivery runs.
	};

	const deliverResults = async () => {
		// Result pings can arrive during active work: the parent decides whether to
		// address a finish straight away or keep working and pull via check_subagents.
		if (!runtime || shuttingDown || delivering || deliveryPaused || ownRecordFailed()) return;
		const agentDir = getAgentDir();
		const children = getCachedRecords(agentDir).filter((record) => record.parentRunId === runtime!.runId);
		const pending = unpinged(children);
		if (pending.length === 0) {
			refreshKeepAlive();
			return;
		}
		const parts = pending.map((record) => formatPing(record));
		const intro =
			pending.length === 1
				? `Subagent finished:`
				: `${pending.length} subagents finished:`;
		// Pi's extension binding returns void, not a model-completion receipt.
		// At idle it starts the prompt directly instead of queueing; while
		// streaming it queues as steering. Also honor rejection from hosts
		// that return a promise.
		delivering = true;
		try {
			await pi.sendMessage(
				{
					customType: "subagent-results",
					content: `${intro}\n\n${parts.join("\n")}\n\nUse check_subagents to read results.`,
					display: false,
					details: { notifiedKeys: pending.map(resultKey) },
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
			rememberNotified(pending);
			reapOwnedIfDrained(agentDir);
			refreshKeepAlive();
		} finally {
			delivering = false;
		}
	};

	pi.on("agent_start", (_event, ctx) => {
		agentActive = true;
		deliveryPaused = false;
		activeSignal = ctx.signal;
		// Own-turn abort for mesh interrupts: every turn arms a fresh handle.
		if (ctx && typeof ctx.abort === "function") abortOwn = () => ctx.abort();
		hasRunStarted = true;
		if (pendingStartMesh.length > 0) {
			const pending = pendingStartMesh.splice(0);
			void (async () => {
				for (const item of pending) {
					if (shuttingDown) break;
					// An interrupt to a not-yet-started target waits as a steer.
					await injectMeshNow(item.from, item.mode === "interrupt" ? "steer" : item.mode, item.text);
				}
			})();
		}
	});
	pi.on("message_end", (event) => {
		if (event.message.role === "assistant" && event.message.stopReason === "aborted") deliveryPaused = true;
	});
	// Mirror Pi's own terminal-progress window (turn_start→agent_end): while
	// it drives, the status widget yields the OSC 9;4 indicator silently, and
	// once it goes quiet the widget asserts progress for a busy subtree.
	// Closure state, like agentActive below: one flag per extension instance,
	// shared with the widget factory so the wiring is observable, not global.
	let mainDriving = false;
	pi.on("turn_start", () => {
		mainDriving = true;
	});
	pi.on("agent_end", () => {
		mainDriving = false;
	});
	pi.on("agent_settled", () => {
		agentActive = false;
		if (activeSignal?.aborted) deliveryPaused = true;
		if (!deliveryPaused) scheduleDelivery(0);
		void deliverPendingAfterAbort();
	});
	pi.on("session_tree", (_event, ctx) => {
		restoreReceipts(ctx.sessionManager.getBranch());
		// Replace, never merge: a fork copies a subset of entries, so a stale-high
		// floor would under-report the new file forever.
		restoreCostFloor(costFloor, ctx.sessionManager);
	});

	// Flush unreported descendant spend as usage on completed tool results.
	// Finished bodies are never attached here: finishes arrive as steering pings
	// (deliverResults) and full text is pulled via check_subagents.
	pi.on("tool_result", (event, ctx) => {
		if (ctx.signal?.aborted) { deliveryPaused = true; return; }
		if (!runtime || shuttingDown || delivering || deliveryPaused) return;
		// Custom tools may use scalar/array details. Leave their result shape alone.
		if (event.details !== undefined && (!event.details || typeof event.details !== "object" || Array.isArray(event.details))) return;
		const details = event.details as Record<string, unknown> | undefined;
		const agentDir = getAgentDir();
		const records = getCachedRecords(agentDir);
		// Flush unreported descendant spend as usage on this tool result, whatever
		// the tool was. Independent of pending reports: running children accrue
		// cost with no report yet, and terminal states all leave final usage behind.
		let cost: { usage: AttributedUsage; receipt: Record<string, UsageSummary> } | undefined;
		try {
			cost = computeFlush(records, runtime!.runId, costFloor);
		} catch {
			// A registry hiccup degrades to skipping cost this flush, never to a broken tool result.
			cost = undefined;
		}
		if (!cost) return;
		return {
			details: {
				...details,
				...(cost ? { costReported: cost.receipt } : {}),
			},
			...(cost ? { usage: cost.usage } : {}),
		};
	});

	pi.registerFlag("subagent-depth", {
		description: "Maximum recursive subagent depth (any non-negative integer)",
		type: "string",
	});

	pi.on("session_start", (_event, ctx) => {
		drainPendingCollapse();
		shuttingDown = false;
		agentActive = false;
		isIdle = () => ctx.isIdle?.() ?? !agentActive;
		if (typeof ctx.abort === "function") abortOwn = () => ctx.abort();
		deliveryPaused = false;
		deliveredResults.clear();
		notifiedResults.clear();
		const runId = process.env.PI_SUBAGENT_RUN_ID || ctx.sessionManager.getSessionId();
		const rootRunId = process.env.PI_SUBAGENT_ROOT_ID || runId;
		hasRunStarted = false;
		pendingStartMesh.length = 0;
		pendingMeshAfterAbort.length = 0;
		ownInterruptPending = false;
		try { clearInterrupting(getAgentDir(), runId); } catch { /* best effort */ }
		restoreReceipts(ctx.sessionManager.getBranch?.() ?? [], runId);
		restoreCostFloor(costFloor, ctx.sessionManager);
		try {
			runtime = {
				runId,
				rootRunId,
				depth: currentDepth(),
				settings: loadSettings({
					agentDir: getAgentDir(),
					cwd: ctx.cwd,
					projectTrusted: ctx.isProjectTrusted(),
					depthFlag: typeof pi.getFlag("subagent-depth") === "string" ? String(pi.getFlag("subagent-depth")) : undefined,
				}),
				projectTrusted: ctx.isProjectTrusted(),
			};
		} catch (error) {
			runtime = undefined;
			if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}

		if (!runtime) return;
		try {
			// Best-effort rotation of terminal records; keeps every registry
			// scan (widget, tool_result, checks) proportional to live work.
			// Undelivered runs are covered too: anything terminal older than
			// the threshold has no live claimant left to read it.
			const DAY_MS = 24 * 3600 * 1000;
			pruneRecords(getAgentDir(), {
				olderThanMs: (runtime.settings.pruneDeliveredAfterDays ?? 14) * DAY_MS,
				keepMinimum: runtime.settings.pruneDeliveredKeep ?? 50,
				undeliveredAfterMs: (runtime.settings.pruneUndeliveredAfterDays ?? 30) * DAY_MS,
				undeliveredKeep: runtime.settings.pruneUndeliveredKeep ?? 500,
			});
		} catch {
			// Rotation must never break session startup.
		}
		refreshKeepAlive();
		scheduleDelivery();

		// Socket mesh: this session is addressable tree-wide by its run id.
		// Binding never breaks startup; without it only owned children are reachable.
		// Capture the directory synchronously: async continuations below may
		// run after the host has moved on (tests multiplex several sessions).
		const meshAgentDir = getAgentDir();
		const startRuntime = runtime;
		const meshRunId = runtime.runId;
		void (async () => {
		try {
			const previous = meshServer;
			if (previous) {
				try { await previous.close(); } catch { /* replaced */ }
				if (meshServer === previous) meshServer = undefined;
			}
			if (shuttingDown || runtime !== startRuntime) return;
			meshBindCooldown = 0;
			const outcome = await bindMeshServer(meshAgentDir);
			if (outcome.aborted || shuttingDown || runtime !== startRuntime) return;
			noteMeshBindOutcome(outcome.error, ctx.hasUI ? ctx.ui : undefined);
		} catch {
			if (runtime === startRuntime) meshServer = undefined;
		}
		if (shuttingDown || runtime !== startRuntime) return;
		// Stale socket sweep: files no live run claims and nothing listens
		// on are unlinked (senders would otherwise pay wait timeouts on
		// dead names). Runs after the bind so this session's own fresh
		// socket is connectable and therefore never swept.
		try {
			const liveNames = new Set(
				getCachedRecords(meshAgentDir)
					.filter((record) => !isTerminalStatus(record.status))
					.map((record) => `${sanitizeRunId(record.runId)}.sock`),
			);
			liveNames.add(`${sanitizeRunId(meshRunId)}.sock`);
			await sweepStaleSockets(meshSocketDir(meshAgentDir), (file) => liveNames.has(file));
		} catch {
		// Sweep is hygiene; a failure must not break startup.
		}
		})().catch(() => {
			// Mesh setup is best effort and never breaks session startup.
		});

		sessionAbort = new AbortController();

		// A /reload tears down live children with the old runtime; restart the
		// ones it interrupted so active work continues instead of dying cancelled.
		// No markers exist on ordinary starts, so this is a no-op there.
		void resumeInterruptedChildren({
			cwd: ctx.cwd,
			scopedModels: Array.isArray((ctx as { scopedModels?: unknown }).scopedModels)
				? (ctx as unknown as { scopedModels: Array<{ model: { provider: string; id: string }; thinkingLevel?: string }> }).scopedModels.map(({ model, thinkingLevel }) => ({ provider: model.provider, id: model.id, thinkingLevel }))
				: [],
			ui: (ctx as { ui?: unknown }).ui,
			hasUI: ctx.hasUI,
		}).catch(() => {
			// Best effort: resume failures are reported per-child (or silently
			// dropped headless) and never break session startup.
		});

		if (ctx.mode !== "tui") return;

		ctx.ui.setWidget(
			"subagents",
			(tui, theme) => {
				widget?.dispose();
				widget = new SubagentStatusWidget(
					tui,
					theme,
					getAgentDir(),
					runtime!.runId,
					{ hideAfterMinutes: runtime!.settings.hideUncollectedAfterMinutes ?? 10 },
					{
						showTerminalProgress: () => pi.getSettings().terminal?.showTerminalProgress === true,
						isMainDriving: () => mainDriving,
					},
				);
				return widget;
			},
			{ placement: "belowEditor" },
		);
	});

	pi.registerMessageRenderer("subagent-results", (message, _options, _theme) => {
		const text = typeof message.content === "string" ? message.content : "";
		return new Markdown(text, 1, 0, getMarkdownTheme());
	});

	const trackChild = (record: AgentRecord) => {
		if (shuttingDown) return;
		if (!isTerminalStatus(record.status)) {
			// A nonterminal transition proves a tracked run is alive, so start
			// keep-alive and the spinner directly without rescanning the registry
			// on every streamed/tool event. Terminal transitions reconcile the
			// whole subtree below.
			ensureKeepAlive();
			widget?.pokeProgress(true);
			return;
		}
		refreshKeepAlive();
		// Every parent-observed terminal transition (settle, cancel) syncs the
		// tab spinner at once; the tree tick stays a backstop for changes no
		// parent observes (mesh-down self-finalize).
		widget?.pokeProgress();
		scheduleDelivery();
	};
	// Self-reported completion: a live parent process owns our monitor (even
	// when its session finished its own turn and waits for live children), so
	// our terminal settle reaches it normally. Only an orphan — failed/crashed
	// parent or a dead parent process — must finalize its own record and wake
	// the nearest healthy ancestor (see self-report.ts). The root session is
	// never a subagent run.
	const handleOwnSettle = async (event: SettleEventLike): Promise<void> => {
		try {
			if (!runtime) return;
			const runId = process.env.PI_SUBAGENT_RUN_ID;
			if (!runId || runId !== runtime.runId) return;
			if (event?.continue === true) return;
			const pending = (event?.context as { pendingMessages?: unknown } | undefined)?.pendingMessages;
			if (Array.isArray(pending) && pending.length > 0) return;
			const agentDir = getAgentDir();
			const rows = getCachedRecords(agentDir);
			const own = rows.find((record) => record.runId === runId);
			if (!own) return;
			const parent = rows.find((record) => record.runId === own.parentRunId);
			// A failed parent cannot receive; a live parent process owns our
			// monitor and settles/wakes itself even after its session settles.
			if (parent && parent.status !== "failed") {
				if (!parent.pid || isProcessAlive(parent.pid)) return;
			}
			const summary = summarizeSettleEvent(event);
			// A completed turn with live descendants is waiting, not finished:
			// do not finalize or notify anyone until the subtree drains and this
			// session wakes to settle again.
			if (summary.status === "completed" && descendantsOf(rows, runId).some((record) => !isTerminalStatus(record.status))) return;
			if (finalizeOwnRun(agentDir, runId, summary) !== "written") return;
			// Notify the root (best effort); an offline root sees the finalized
			// record when it next starts or checks.
			if (runtime.rootRunId !== runId) {
				try {
					await sendMeshMessage({ socketDir: meshSocketDir(agentDir), toRunId: runtime.rootRunId, fromRunId: runId, type: "settled", payload: { status: summary.status } });
				} catch {
					// Offline root: the terminal record remains authoritative.
				}
			}
			if (!parent) return;
			const ownDepth = runtime.depth;
			const ownSettings = runtime.settings;
			const ownTrusted = runtime.projectTrusted;
			await maybeWakeParent({
				agentDir,
				ownRunId: runId,
				canLaunch: () => !gate.isFull(ownSettings.maxConcurrency),
				buildContext: (wakee) => ({
					agentDir,
					parentRunId: wakee.parentRunId,
					rootRunId: wakee.rootRunId,
					currentDepth: ownDepth,
					settings: ownSettings,
					parentTools: typeof (pi as { getActiveTools?: unknown }).getActiveTools === "function"
						? (pi as unknown as { getActiveTools: () => string[] }).getActiveTools()
						: [],
					scopedModels: [],
					parentCwd: own.cwd,
					projectTrusted: ownTrusted,
					signal: new AbortController().signal,
					sessionSignal: sessionAbort.signal,
					onRecord: trackChild,
					onSettled: trackChild,
				}),
			});
		} catch {
			// Best effort: self-report must never break settling.
		}
	};
	pi.on("agent_before_settle", (event) => {
		void handleOwnSettle(event as SettleEventLike).catch(() => {});
	});

	const resolveRecord = (target: string): AgentRecord => {
		if (!runtime) throw new Error("Subagent extension settings failed to initialize");
		const resolved = resolveAgentPath(getCachedRecords(getAgentDir()), { anchorRunId: runtime.runId, rootRunId: runtime.rootRunId, target });
		if (!resolved.record) throw new Error(`"${target.trim()}" is the root session, not a subagent.`);
		return resolved.record;
	};

	const makeUiHandler = (ui: any) => async (child: AgentRecord, request: any) => {
		const title = `[${child.name}] ${request.title || "Subagent request"}`;
		const opts = typeof request.timeout === "number" ? { timeout: request.timeout } : undefined;
		// Dialogs resolve undefined on dismissal; the child protocol only
		// understands explicit cancellation, so normalize at the boundary.
		const answer = async <T>(ask: Promise<T | undefined>): Promise<{ value: T } | { cancelled: true }> => {
			const value = await ask;
			return value === undefined ? { cancelled: true } : { value };
		};
		switch (request.method) {
			case "select": return answer(ui.select(title, request.options ?? [], opts));
			case "confirm": return { confirmed: await ui.confirm(title, request.message ?? "", opts) };
			case "input": return answer(ui.input(title, request.placeholder, opts));
			case "editor": return answer(ui.editor(title, request.prefill));
			case "notify": ui.notify(`[${child.name}] ${request.message ?? ""}`, request.notifyType);
		}
	};

	/** Interrupt runs down the supervision line: the sender must stand above
	 * the target in the tree (parent, grandparent, root). Siblings,
	 * children, and the root itself never qualify. */
	const isAncestorScope = (records: AgentRecord[], senderRunId: string, target: AgentRecord): boolean => {
		// Roots keep no record, so a walk alone never reaches a root sender:
		// the tree root stands above every node in it.
		if (target.rootRunId === senderRunId) return true;
		const byId = new Map(records.map((record) => [record.runId, record]));
		const visited = new Set<string>();
		let id: string | undefined = target.parentRunId;
		while (id && !visited.has(id)) {
			if (id === senderRunId) return true;
			visited.add(id);
			id = byId.get(id)?.parentRunId;
		}
		return false;
	};

	/** Restart children a /reload interrupted. Only claims runs still carrying
	 * their reload-interrupt marker for the interrupted execution: explicitly
	 * cancelled children carry no marker and finished children are never
	 * marked, so neither is resurrected. Orphans (direct parent settled while
	 * they still ran) are adopted so the interrupted turn keeps a live claimant. */
	const resumeInterruptedChildren = async (resumeCtx: {
		cwd: string;
		scopedModels: Array<{ provider: string; id: string; thinkingLevel?: string }>;
		ui: any;
		hasUI: boolean;
	}): Promise<void> => {
		if (!runtime || shuttingDown) return;
		const agentDir = getAgentDir();
		const markers = new Map<string, ReloadInterruptMarker>();
		try {
			for (const marker of listReloadInterrupted(agentDir)) markers.set(marker.runId, marker);
		} catch {
			return;
		}
		if (markers.size === 0) return;
		const all = getCachedRecords(agentDir);
		const byId = new Map(all.map((record) => [record.runId, record]));
		const candidates = descendantsOf(all, runtime.runId).filter((record) => {
			if (!markers.has(record.runId)) return false;
			if (record.parentRunId === runtime!.runId) return true;
			const parent = byId.get(record.parentRunId);
			return !parent || isTerminalStatus(parent.status);
		});
		for (const candidate of candidates) {
			if (!runtime || shuttingDown) return;
			try {
				const latest = getCachedRecords(agentDir).find((item) => item.runId === candidate.runId) ?? candidate;
				const marker = readReloadInterrupted(agentDir, candidate.runId);
				if (!marker || latest.status !== "cancelled" || latest.resultsDelivered || (marker.executionId ?? null) !== (latest.executionId ?? null)) {
					try { clearReloadInterrupted(agentDir, candidate.runId); } catch {
						// Best effort.
					}
					continue;
				}
				if (latest.parentRunId !== runtime.runId) {
					// The direct parent is already being resumed by its own fresh
					// session (or is still live). Leave this marker for that parent:
					// adopting here would steal the child into the root tree.
					const parent = getCachedRecords(agentDir).find((item) => item.runId === latest.parentRunId);
					if (parent && !isTerminalStatus(parent.status)) continue;
					// Adoption stays visible: tag the previous parent and keep the
					// sibling name unique so the adopted run never looks promoted
					// and its path never goes ambiguous.
					const previousParent = latest.parentRunId;
					await withRecordLock(agentDir, latest.runId, () => {
						const current = readRecords(agentDir).find((item) => item.runId === latest.runId) ?? latest;
						if (current.parentRunId !== runtime!.runId) {
							saveRecord(agentDir, {
								...current,
								parentRunId: runtime!.runId,
								adoptedFrom: current.adoptedFrom ?? previousParent,
								name: uniqueSiblingName(readRecords(agentDir), runtime!.runId, current.name),
							});
						}
					});
				}
				// resumeSubagent consumes the marker under its own lock. Runs that
				// never started have no transcript: restart them with the original task.
				await resumeSubagent(
					latest,
					latest.sessionFile ? RELOAD_RESUME_MESSAGE : latest.task,
					{
						agentDir,
						parentRunId: runtime.runId,
						rootRunId: runtime.rootRunId,
						currentDepth: runtime.depth,
						settings: runtime.settings,
						parentTools: typeof (pi as { getActiveTools?: unknown }).getActiveTools === "function"
							? (pi as unknown as { getActiveTools: () => string[] }).getActiveTools()
							: [],
						scopedModels: resumeCtx.scopedModels,
						parentCwd: resumeCtx.cwd,
						projectTrusted: runtime.projectTrusted,
						signal: sessionAbort.signal,
						sessionSignal: sessionAbort.signal,
						onRecord: trackChild,
						onUiRequest: resumeCtx.hasUI && resumeCtx.ui ? makeUiHandler(resumeCtx.ui) : undefined,
						onSettled: trackChild,
					},
					{ claimReloadMarker: true },
				);
			} catch (error) {
				// A failed resume must not retry-loop on later starts: leave the
				// child cancelled and drop the intent.
				try { clearReloadInterrupted(agentDir, candidate.runId); } catch {
					// Best effort.
				}
				if (resumeCtx.hasUI && resumeCtx.ui) {
					try {
						resumeCtx.ui.notify(`Could not resume interrupted subagent ${candidate.name}: ${error instanceof Error ? error.message : String(error)}`, "error");
					} catch {
						// Best effort.
					}
				}
			}
		}
	};

	pi.on("session_shutdown", async (event, ctx) => {
		shuttingDown = true;
		widget?.dispose();
		widget = undefined;
		if (ctx.mode === "tui") ctx.ui.setWidget("subagents", undefined);
		if (deliveryTimer) {
			clearTimeout(deliveryTimer);
			deliveryTimer = undefined;
		}
		if (keepAlive) {
			clearInterval(keepAlive);
			keepAlive = undefined;
		}
		sessionAbort.abort();
		try { await meshServer?.close(); } catch { /* best effort */ }
		meshServer = undefined;
		// This pi process is going away: stop every live descendant. Terminal
		// children were already reaped on settle; this is a safety net for
		// stragglers plus the await for still-running turns.
		if (!runtime) return;
		const agentDir = getAgentDir();
		try { clearInterrupting(agentDir, runtime.runId); } catch { /* best effort */ }
		// A reload tears down this runtime but the session continues: leave a
		// resume marker on every still-running descendant so the fresh runtime
		// restarts them instead of losing active work. Other shutdown reasons
		// (quit, session switch) keep the cancel-and-stop behavior below.
		if ((event as { reason?: string } | undefined)?.reason === "reload") {
			try {
				const owned = new Set(descendantsOf(getCachedRecords(agentDir), runtime.runId).map((child) => child.runId));
				for (const record of readRecords(agentDir)) {
					if (!owned.has(record.runId) || isTerminalStatus(record.status)) continue;
					try { markReloadInterrupted(agentDir, record); } catch {
						// Marking must never block teardown of the old runtime.
					}
				}
			} catch {
			// Marking must never block teardown of the old runtime.
			}
		}
		// A finished session being reaped (harness teardown after settle) leaves
		// its live subtree alone: grandchildren outlive their parents and
		// self-report, so cancelling here would murder work the wake chain
		// was built to save. A waiting parent (idle waiting for children) is
		// equally finished with its own turn and keeps its subtree. Reload
		// marks + restarts everything below; any other teardown of a live (or
		// root) session still cancels the tree.
		const shutdownRuntime = runtime;
		const ownId = process.env.PI_SUBAGENT_RUN_ID;
		const own = ownId ? readRecords(agentDir).find((candidate) => candidate.runId === shutdownRuntime.runId) : undefined;
		const spareLiveTree = (event as { reason?: string } | undefined)?.reason !== "reload" && !!own && (isTerminalStatus(own.status) || isWaitingForChildren(own));
		const records = descendantsOf(getCachedRecords(agentDir), shutdownRuntime.runId);
		const byId = new Map(records.map((record) => [record.runId, record]));
		// Ancestors of non-terminal runs are still needed as their pipes/monitor
		// hosts, even when those ancestors already settled (terminal).
		const neededAncestors = new Set<string>();
		if (spareLiveTree) {
			for (const record of records) {
				if (isTerminalStatus(record.status)) continue;
				let ancestorId: string | undefined = record.parentRunId;
				while (ancestorId && ancestorId !== shutdownRuntime.runId && !neededAncestors.has(ancestorId)) {
					neededAncestors.add(ancestorId);
					ancestorId = byId.get(ancestorId)?.parentRunId;
				}
			}
		}
		const spared = (record: AgentRecord) =>
			spareLiveTree && (!isTerminalStatus(record.status) || neededAncestors.has(record.runId));
		for (const record of records.slice().reverse()) {
			if (spared(record)) continue;
			try {
				if (isTerminalStatus(record.status)) {
					if (record.pid && isProcessAlive(record.pid)) killPidTree(record.pid, record.pidStartTime);
				} else {
					await cancelSubagent(agentDir, record);
				}
			} catch {
				// Cross-process cleanup is best effort. Owned children are awaited below.
			}
		}
		// Spared runs keep their processes: their monitors die with this process
		// anyway, but the detached session must survive to self-report.
		await terminateOwnedSubagents(records.filter((record) => !spared(record)).map((record) => record.runId));
		// An unowned process (resumed by a dying sibling) has no monitor to clear
		// its pid on exit; clear it here if this process still owns the record.
		try {
			const ownId = process.env.PI_SUBAGENT_RUN_ID;
			if (ownId && ownId === runtime.runId) {
				const latest = readRecords(agentDir).find((record) => record.runId === runtime!.runId);
				if (latest && latest.pid === process.pid) clearRecordPid(agentDir, latest);
			}
		} catch {
			// Best effort: a stale pid is reconciled by liveness checks.
		}
	});

	registerTool({
		name: "spawn_agent",
		label: "Spawn Agent",
		description:
			"Start a background subagent. It can spawn its own subagents. It returns immediately. When it finishes, you get a completion notice that wakes you even after your turn settles; do not sleep, poll, or busy-wait for it. Use check_subagents to read the result.",
		promptSnippet: "Delegate work to a background subagent",
		promptGuidelines: [
			"spawn_agent returns immediately. Keep working while the child runs, then finish your turn when you have nothing else to do.",
			"Waiting for subagents is event-driven: end your turn and a completion notice wakes you when a child settles. Do not sleep, poll, or busy-wait to wait on children.",
			"Use check_subagents to read results after a notice. cancel_subagent stops a runaway.",
		],
		parameters: SpawnAgentSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!runtime) throw new Error("Subagent extension settings failed to initialize");
			await ensureMeshBound(ctx?.ui);
			const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const record = await startSubagent(
				{
					task: params.task,
					name: params.name,
					cwd: params.cwd ? resolve(ctx.cwd, params.cwd) : undefined,
					model: params.model,
					thinking: params.thinking,
					tools: params.tools,
					maxDepth: params.maxDepth,
				},
				{
					agentDir: getAgentDir(),
					parentRunId: runtime.runId,
					rootRunId: runtime.rootRunId,
					currentDepth: runtime.depth,
					settings: runtime.settings,
					parentModel,
					parentThinking: ctx.thinkingLevel ?? "off",
					parentTools: pi.getActiveTools(),
					scopedModels: ctx.scopedModels.map(({ model, thinkingLevel }) => ({ provider: model.provider, id: model.id, thinkingLevel })),
					parentCwd: ctx.cwd,
					projectTrusted: runtime.projectTrusted,
					rpcRequestTimeoutMs: runtime.settings.rpcRequestTimeoutMs,
					rpcStartupTimeoutMs: runtime.settings.rpcStartupTimeoutMs,
					signal,
					sessionSignal: sessionAbort.signal,
					onRecord: trackChild,
					onUiRequest: makeUiHandler(ctx.ui),
					onSettled: trackChild,
				},
			);
			return {
				content: [
					{
						type: "text",
						text: `Spawned subagent "${record.name}" (run ${shortId(record.runId)}, depth ${record.depth}/${record.maxDepth}, model ${record.model}). It is ${record.status === "queued" ? "queued" : "running in the background"}. Continue your other work, or end your turn when you have nothing else to do: a completion notice wakes you when it finishes. Do not sleep or poll. Use check_subagents to read its result.`,
					},
				],
				details: { record },
			};
		},
		renderCall(args, theme) {
			const name = args.name;
			const model = args.model ? ` · ${args.model}` : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("spawn_agent"))} ${theme.fg("accent", name)}${theme.fg("dim", model)}`, 0, 0);
		},
		renderResult(result, _options, theme) {
			const record = (result.details as { record?: AgentRecord } | undefined)?.record;
			if (!record) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			return new Text(
				`${theme.fg("accent", "◌")} ${theme.fg("accent", record.name)} ${theme.fg("dim", "· spawned in background")}`,
				0,
				0,
			);
		},
	});

	const resolveTargetIds = (requested: readonly string[] | undefined): Set<string> | undefined => {
		if (!requested || requested.length === 0) return undefined;
		if (!runtime) throw new Error("Subagent extension settings failed to initialize");
		const agentDir = getAgentDir();
		return new Set(requested.map((target) => {
			const resolved = resolveAgentPath(getCachedRecords(agentDir), { anchorRunId: runtime!.runId, rootRunId: runtime!.rootRunId, target });
			if (!resolved.record) throw new Error(`"${target.trim()}" is the root session, not a subagent.`);
			return resolved.record.runId;
		}));
	};
	const snapshotWithTargets = (targetIds: Set<string> | undefined) => {
		if (!runtime) throw new Error("Subagent extension settings failed to initialize");
		const agentDir = getAgentDir();
		const all = getCachedRecords(agentDir);
		const rows = descendantsOf(all, runtime!.runId);
		if (!targetIds) return rows;
		const selected = rows.filter((record) => targetIds.has(record.runId));
		const seen = new Set(selected.map((record) => record.runId));
		const byId = new Map(all.map((record) => [record.runId, record]));
		for (const id of targetIds) {
			if (!seen.has(id)) {
				const record = byId.get(id);
				if (record) { selected.push(record); seen.add(id); }
			}
		}
		return selected;
	};
	registerTool({
		name: "check_subagents",
		label: "Check Subagents",
		description:
			"Check your subagents without waiting. Omit targets to check all of them. check_subagents delivers each finished direct-child result once with its full body. Delivered results never repeat. Each row includes its transcript path when available. The footer lists uncollected results. They hide after 10 minutes. To wait for running children, end your turn: completion notices wake you. Never sleep or poll.",
		promptSnippet: "Check subagent results",
		promptGuidelines: [
			"check_subagents never waits. To wait for running children, finish your turn: a completion notice wakes you when a child settles. Never sleep or poll.",
		],
		parameters: CheckSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!runtime) throw new Error("Subagent extension settings failed to initialize");
			await ensureMeshBound(ctx?.ui);
			const agentDir = getAgentDir();
			const targetIds = resolveTargetIds(params.targets);
			const hideGate: UncollectedHideGate = {
				hideAfterMinutes: runtime!.settings.hideUncollectedAfterMinutes ?? 10,
			};
			const rows = targetIds ? snapshotWithTargets(targetIds) : snapshotWithTargets(undefined).filter((record) => {
				if (!isTerminalStatus(record.status) || record.resultsDelivered) return true;
				return !hideUncollectedRow(record, Date.now(), hideGate);
			});
			// This session owns delivery only for its direct children. Descendant
			// results remain visible, but their direct parent must claim them.
			const newlyFinished = undelivered(rows.filter((record) => record.parentRunId === runtime!.runId));
			rememberDelivered(newlyFinished);
			reapOwnedIfDrained(agentDir);
			if (rows.length === 0) {
				return { content: [{ type: "text", text: "No subagents have been spawned by this session." }], details: { records: [] } };
			}
			const descendantIds = new Set(descendantsOf(getCachedRecords(agentDir), runtime!.runId).map((record) => record.runId));
			const running = rows.filter((record) => !isTerminalStatus(record.status));
			const newlyFinishedIds = new Set(newlyFinished.map((record) => record.runId));
			const observedDescendants: string[] = [];
			const sections = rows
				.filter(
					(record) =>
						!isTerminalStatus(record.status) ||
						newlyFinishedIds.has(record.runId) ||
						(record.parentRunId !== runtime!.runId && !record.resultsDelivered && !seenDescendantResults.has(resultKey(record))),
				)
				.map((record) => {
					if (record.parentRunId !== runtime!.runId && isTerminalStatus(record.status)) {
						const key = resultKey(record);
						seenDescendantResults.add(key);
						observedDescendants.push(key);
						try {
							markFooterDismissed(agentDir, record, runtime!.runId, key);
						} catch {
							// Dismissal is best effort; memory still hides it this session.
						}
					}
					const readOnly = record.parentRunId !== runtime!.runId
						? descendantIds.has(record.runId) ? " · read-only descendant" : " · read-only"
						: "";
					const transcript = record.sessionFile ? ` · transcript ${record.sessionFile}` : "";
					const meta = `${record.model} · depth ${record.depth}/${record.maxDepth} · ${record.cwd}${record.runId ? ` · run ${shortId(record.runId)}` : ""}${transcript}${readOnly}${record.parentRunId !== runtime!.runId ? ` · via ${senderName(record.parentRunId)}` : ""}${record.adoptedFrom ? ` · adopted from ${senderName(record.adoptedFrom)}` : ""}${readMeshOffline(agentDir, record.runId) ? " · mesh offline" : ""}`;
					return formatResult(record, meta);
				});
			const summary =
				running.length > 0
					? `${rows.length - running.length}/${rows.length} finished, ${running.length} still running.`
					: `All ${rows.length} subagent${rows.length === 1 ? "" : "s"} finished.`;
			const sectionText = sections.length > 0 ? sections.join("\n\n") : "No new subagent results since the last check.";
			return {
				content: [{ type: "text", text: `${summary}\n\n${sectionText}` }],
				details: { records: rows, resultKeys: newlyFinished.map(resultKey), seenDescendantResults: observedDescendants },
			};
		},
	});

	registerTool({
		name: "send_to_subagent",
		label: "Send to Subagent",
		description: "Send a message to any subagent except your own session. Address it by path, name, run id, or session id. Steer applies after the target's current tool call. followUp waits for the target to settle. interrupt stops a descendant's tool call and applies on arrival. Interrupt runs down the supervision line only. Other interrupts arrive as steering. A finished session resumes from its transcript. A queued session gets the message at start.",
		promptSnippet: "Message any subagent",
		parameters: SendSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!runtime) throw new Error("Subagent extension settings failed to initialize");
			await ensureMeshBound(ctx?.ui);
			const mode = normalizeMessageMode(params.mode);
			const agentDir = getAgentDir();
			const records = getCachedRecords(agentDir);
			const resolved = resolveAgentPath(records, { anchorRunId: runtime!.runId, rootRunId: runtime!.rootRunId, target: params.target });
			const record = resolved.record;
			// Interrupt scope follows the recipient after failed-node forwarding;
			// the delivery layer itself owns the forwarding and its message text.
			const scopeTarget = record?.status === "failed" ? forwardTargetForFailed(records, record).record : record;
			const refused = mode === "interrupt" && (!scopeTarget || !isAncestorScope(records, runtime!.runId, scopeTarget));
			const effectiveMode = refused ? "steer" : mode;
			const refuse = (): never => {
				if (scopeTarget) throw new Error(`Cannot interrupt ${scopeTarget.name}. Interrupt runs down the supervision line only. Sent as steering instead.`);
				throw new Error(`Cannot interrupt the root session. Interrupt runs down the supervision line only. Sent as steering instead.`);
			};
			const effectiveSignal = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
			const resume = record && ctx?.scopedModels && ctx?.cwd
				? {
					buildContext: (target: AgentRecord) => ({
						agentDir,
						parentRunId: target.parentRunId,
						rootRunId: target.rootRunId,
						currentDepth: runtime!.depth,
						settings: runtime!.settings,
						parentTools: typeof (pi as { getActiveTools?: unknown }).getActiveTools === "function"
							? (pi as unknown as { getActiveTools: () => string[] }).getActiveTools()
							: [],
						scopedModels: ctx.scopedModels.map(({ model, thinkingLevel }) => ({ provider: model.provider, id: model.id, thinkingLevel })),
						parentCwd: ctx.cwd,
						projectTrusted: runtime!.projectTrusted,
						signal: effectiveSignal,
						sessionSignal: sessionAbort.signal,
						onRecord: trackChild,
						onUiRequest: makeUiHandler(ctx.ui),
						onSettled: trackChild,
					}),
				}
				: undefined;
			const outcome = await deliverMessage({
				agentDir,
				fromRunId: runtime!.runId,
				target: record,
				rootRunId: record ? undefined : resolved.runId,
				text: params.message,
				mode: effectiveMode,
				signal: effectiveSignal,
				queueIfNotStarted: true,
				forbidSelf: true,
				forwardedText: (failed, text) =>
					`Message for failed subagent ${failed.map((item) => item.name).join(" -> ")} (forwarded): ${text}`,
				resume,
			});
			const failed = outcome.failed;
			// Mesh arrivals (including the root) audit themselves in the
			// receiver; every other transport (live RPC, starting queue,
			// queued parking, transcript resume) is audited here so every
			// delivered cross message lands in the target's log exactly once.
			const auditTarget = async (runId: string) => {
				try {
					await appendAgentMessage(agentDir, runId, { from: senderName(runtime!.runId), mode: effectiveMode, text: outcome.text });
				} catch {
					// Audit is best effort; delivery already succeeded.
				}
			};
			if (outcome.kind === "self") {
				if (failed.length > 0) {
					return {
						content: [{ type: "text", text: `${failed[0]!.name} failed and cannot receive messages.` }],
						details: { record: failed[0]! },
					};
				}
				throw new Error("Cannot target this session itself.");
			}
			if (outcome.kind === "root") {
				if (refused) refuse();
				const baseReceipt = effectiveMode === "followUp"
					? `Sent follow-up message to the root session: received, delivers when it settles.`
					: `Sent steering message to the root session: received, delivers after its current tool call.`;
				const receipt = failed.length > 0
					? `Forwarded message from failed subagent ${failed.map((item) => item.name).join(" -> ")} to the root session. ${baseReceipt}`
					: baseReceipt;
				return { content: [{ type: "text", text: receipt }], details: failed.length > 0 ? { record: failed[0] } : {} };
			}
			if (outcome.kind === "resume-failed") throw outcome.error;
			if (outcome.kind === "failed") throw new Error(`${outcome.record.name} failed and cannot receive messages.`);
			if (outcome.kind === "unreachable" || outcome.kind === "gate-full") throw new Error(`${outcome.record.name} is no longer reachable`);
			if (outcome.kind === "offline") {
				if (!outcome.record) throw new Error(`The root session is offline: ${outcome.error?.message ?? "offline"}`);
				if (!resume) throw new Error(`${outcome.record.name} finished (${outcome.record.status}); retry with session context to resume it`);
				throw outcome.error ?? new Error(`${outcome.record.name} is no longer reachable`);
			}
			if (refused) refuse();
			const deliveredRecord = outcome.record;
			const channel = outcome.kind === "delivered" ? outcome.channel : undefined;
			if (outcome.kind === "queued" || outcome.kind === "resumed" || channel === "live" || channel === "starting") {
				await auditTarget(deliveredRecord.runId);
			}
			const forwardedNote = failed.length > 0
				? `Forwarded from failed subagent ${failed.map((item) => item.name).join(" -> ")} to ${deliveredRecord.name}. `
				: "";
			const liveDelivery = effectiveMode === "followUp"
				? `Sent follow-up message to ${deliveredRecord.name} over its live channel. It waits for the agent to settle.`
				: `Sent steering message to ${deliveredRecord.name} over its live channel. It applies after the current tool call.`;
			const meshDelivery = effectiveMode === "followUp"
				? `Sent follow-up message to ${deliveredRecord.name}: received, delivers when it settles.`
				: `Sent steering message to ${deliveredRecord.name}: received, delivers after its current tool call.`;
			const receipt = forwardedNote + (outcome.kind === "resumed" ? `Resumed ${deliveredRecord.name} from its transcript with a new execution.`
				: channel === "stopped" ? `Interrupted ${deliveredRecord.name}, but it stopped before the message landed.`
				: effectiveMode === "interrupt" && channel === "live" ? `Interrupted ${deliveredRecord.name}. The message applies at once.`
				: effectiveMode === "interrupt" && channel === "mesh" ? `Interrupt sent to ${deliveredRecord.name}. It applies on arrival.`
				: outcome.kind === "queued" || channel === "starting" ? `Queued message for ${deliveredRecord.name}. It is not running yet. It delivers when its session starts.`
				: channel === "live" ? liveDelivery
				: meshDelivery);
			return {
				content: [{ type: "text", text: receipt }],
				details: { record },
			};
		},
	});

	registerTool({
		name: "cancel_subagent",
		label: "Cancel Subagent",
		description: "Stop a running or queued subagent. Its current turn ends. Its process stops. Send a message later to resume it from its transcript.",
		promptSnippet: "Stop a running subagent",
		parameters: CancelSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			await ensureMeshBound(_ctx?.ui);
			const agentDir = getAgentDir();
			const record = resolveRecord(params.target);
			// An explicit cancellation supersedes any reload-interrupt intent:
			// the user stopped this turn on purpose, so it must not auto-resume
			// (checked before the terminal early-return below, and again after
			// the cancel for the whole subtree).
			try {
				clearReloadInterrupted(agentDir, record.runId);
			} catch {
				// Marker cleanup is best effort; a stale marker is dropped unread
				// when the next session start finds no matching interrupted execution.
			}
			if (isTerminalStatus(record.status)) {
				return { content: [{ type: "text", text: `${record.name} already finished (${record.status}).` }], details: { record } };
			}
			const cancelled = await cancelSubagent(agentDir, record);
			// An explicit cancellation supersedes any reload-interrupt intent:
			// the user stopped this turn on purpose, so it must not auto-resume.
			try {
				clearReloadInterrupted(agentDir, cancelled.runId);
				for (const child of descendantsOf(getCachedRecords(agentDir), cancelled.runId)) {
					clearReloadInterrupted(agentDir, child.runId);
				}
			} catch {
				// Marker cleanup is best effort; a stale marker is dropped unread
				// when the next session start finds no matching interrupted execution.
			}
			trackChild(cancelled);
			return { content: [{ type: "text", text: `Cancelled ${cancelled.name}.` }], details: { record: cancelled } };
		},
	});
}
