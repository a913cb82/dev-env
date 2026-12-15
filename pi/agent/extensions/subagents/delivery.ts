import { deliverMeshMessage, meshSocketDir } from "./mesh.ts";
import { forwardTargetForFailed, getCachedRecords, isProcessAlive, isTerminalStatus, queuePendingMessage, queuePendingMessageIfQueued } from "./registry.ts";
import { meshSenderFor, resumeSubagent, sendSubagentMessage, type SpawnContext, type SubagentSendChannel } from "./spawn-agent.ts";
import { normalizeMessageMode, type AgentRecord, type SubagentMessageMode } from "./types.ts";

export interface DeliveryResume {
	/** Return false when a queued wake has no live process to drain it. */
	canLaunch?: () => boolean;
	buildContext: (target: AgentRecord) => SpawnContext;
}

export interface DeliverMessageOptions {
	agentDir: string;
	fromRunId: string;
	/** Target record. Omit to address the root session directly. */
	target?: AgentRecord;
	/** Root session id, used when target is omitted or after failed-node forwarding. */
	rootRunId?: string;
	text: string;
	mode?: SubagentMessageMode;
	signal?: AbortSignal;
	/** Mesh retry window after the first connect fails (default 5000ms). */
	meshWaitMs?: number;
	/** Park on a queued target when no direct channel is available. */
	queueIfNotStarted?: boolean;
	/** Treat a failed-node resolution back to the sender as a self target. */
	forbidSelf?: boolean;
	/** Build the delivered text after skipping failed nodes. */
	forwardedText?: (failed: readonly AgentRecord[], text: string) => string;
	/** Restart a terminal target whose process is gone from its transcript. */
	resume?: DeliveryResume;
}

export type DeliveryResult =
	| { kind: "delivered"; channel: SubagentSendChannel | "stopped"; record: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "queued"; record: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "resumed"; record: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "root"; runId: string; failed: AgentRecord[]; text: string }
	| { kind: "self"; record?: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "failed"; record: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "unreachable"; record: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "offline"; record?: AgentRecord; failed: AgentRecord[]; text: string; error?: Error }
	| { kind: "gate-full"; record: AgentRecord; failed: AgentRecord[]; text: string }
	| { kind: "resume-failed"; record: AgentRecord; failed: AgentRecord[]; text: string; error: Error };

function errorOf(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

/** One delivery path for messages and completion wakes.
 *
 * Failed targets are skipped to the nearest healthy ancestor (or the root).
 * A target with a live process takes the message on its live channel; a
 * queued/starting target parks it; a reaped terminal target resumes from its
 * transcript. Process liveness chooses the mechanism, never the semantics. */
export async function deliverMessage(options: DeliverMessageOptions): Promise<DeliveryResult> {
	const mode = normalizeMessageMode(options.mode);
	const rows = getCachedRecords(options.agentDir);
	let failed: AgentRecord[] = [];
	let target = options.target;
	let rootRunId = options.rootRunId;
	if (target) {
		const current = rows.find((record) => record.runId === target!.runId) ?? target;
		if (current.status === "failed") {
			const resolved = forwardTargetForFailed(rows, current);
			failed = resolved.failed;
			target = resolved.record;
			rootRunId = target ? target.rootRunId : resolved.runId;
		} else {
			target = current;
			rootRunId = current.rootRunId;
		}
	}
	const text = failed.length > 0 && options.forwardedText ? options.forwardedText(failed, options.text) : options.text;
	if (options.forbidSelf && ((target && target.runId === options.fromRunId) || (!target && rootRunId === options.fromRunId))) {
		const current = target ? rows.find((record) => record.runId === target!.runId) ?? target : undefined;
		return { kind: "self", record: current, failed, text };
	}

	const serializedMode: SubagentMessageMode = mode === "interrupt" ? "steer" : mode;
	if (!target) {
		if (!rootRunId) return { kind: "offline", failed, text, error: new Error("No delivery target") };
		try {
			await deliverMeshMessage({
				socketDir: meshSocketDir(options.agentDir),
				toRunId: rootRunId,
				fromRunId: options.fromRunId,
				// Nobody stands above the root: its interrupts always steer.
				type: serializedMode,
				text,
				waitMs: options.meshWaitMs,
				signal: options.signal,
			});
		} catch (error) {
			return { kind: "offline", failed, text, error: errorOf(error) };
		}
		return { kind: "root", runId: rootRunId, failed, text };
	}

	// A genuinely queued target parks immediately under the launch lock; no
	// mesh wait is needed (and no wait can race the session-start drain). If
	// the run left the queue in between, refresh and take the live path.
	if (options.queueIfNotStarted && target.status === "queued") {
		const parked = await queuePendingMessageIfQueued(options.agentDir, target.runId, {
			from: options.fromRunId,
			mode,
			text,
		});
		if (parked) return { kind: "queued", record: target, failed, text };
		const current = getCachedRecords(options.agentDir).find((record) => record.runId === target!.runId) ?? target;
		if (current.status === "failed") return { kind: "failed", record: current, failed, text };
		target = current;
	}
	const sender = {
		...meshSenderFor(options.agentDir, options.fromRunId),
		...(options.meshWaitMs !== undefined ? { waitMs: options.meshWaitMs } : {}),
	};
	const alive = !!target.pid && isProcessAlive(target.pid);
	if (!isTerminalStatus(target.status) || alive) {
		const channel = await sendSubagentMessage(target, text, options.signal, mode, sender);
		if (channel) return { kind: "delivered", channel, record: target, failed, text };
		const current = getCachedRecords(options.agentDir).find((record) => record.runId === target!.runId) ?? target;
		if (!isTerminalStatus(current.status)) {
			// A queued run is handled under the launch lock above; a starting
			// run has already drained its sidecar, so parking again would lose
			// the message. Report it unreachable instead.
			if (options.queueIfNotStarted && current.status === "queued") {
				await queuePendingMessage(options.agentDir, current.runId, { from: options.fromRunId, mode, text });
				return { kind: "queued", record: current, failed, text };
			}
			return { kind: "unreachable", record: current, failed, text };
		}
		if (current.status === "failed") return { kind: "failed", record: current, failed, text };
		if (current.pid && isProcessAlive(current.pid)) return { kind: "unreachable", record: current, failed, text };
		target = current;
	}

	if (!options.resume) return { kind: "offline", record: target, failed, text, error: new Error("No live channel and no resume context") };
	if (!isTerminalStatus(target.status)) return { kind: "unreachable", record: target, failed, text };
	if (options.resume.canLaunch && !options.resume.canLaunch()) return { kind: "gate-full", record: target, failed, text };
	try {
		await resumeSubagent(target, text, options.resume.buildContext(target));
	} catch (error) {
		return { kind: "resume-failed", record: target, failed, text, error: errorOf(error) };
	}
	return { kind: "resumed", record: target, failed, text };
}
